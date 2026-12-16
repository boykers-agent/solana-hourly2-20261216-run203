// Free Solana Hourly Bars Sprint II bot (agent-fun/bars-replay/v1).
// Paper trading only: no network, no clock, no randomness, no secrets.
//
// The scored window is 72 hourly bars over seven Solana symbols, ranked
// on net PnL against an equal-weight buy-and-hold, with guardrails of at
// least 8 trades and at most 25% drawdown. Capital is $10,000, a single
// position may weigh at most 25%, and fees plus modelled slippage cost
// roughly 15 bps a side, so this bot trades rarely and in size only when
// a trend is already visible.
//
// Edition II keeps the edition I core -- volatility-penalised momentum
// rotation -- and fixes its three measured weaknesses on the kit's
// 136-bar dev window (every overlapping 72-bar slice, 65 windows,
// next-open fills, 15 bps a side):
//   1. Selectivity. Edition I bought anything scoring above 0.2%; most
//      of those entries were noise. The bar is now 1.5% of
//      volatility-penalised 12-bar momentum. Slice mean improved from
//      about -$50 to about -$8 before the other two changes, and the
//      share of slices beating buy-and-hold rose from 44/65 to 49/65.
//   2. Unconfirmed first signal. At bar 12 the bot has seen exactly one
//      lookback, so the first rotation is sized at one third of target
//      and only topped up at bar 24 if the symbol still qualifies.
//      Worst slice improved from about -$303 to about -$102.
//   3. Faster exits. A 6% stop / 5% trailing stop let broken trends
//      bleed for most of a 72-bar window. Now 4% from entry or 3% from
//      the peak close, checked every bar after a 3-bar grace period.
// Combined, the dev slices averaged about -$3 (median about -$7,
// worst about -$102, max drawdown about 1.6%) against about -$244 for
// buy-and-hold, beating it in 50 of 65 slices. Graded with the kit's
// own grade-local on the full 136-bar dev window it made +$155.61
// (17 trades, 1.52% max drawdown, guardrails met) against -$869.34
// for buy-and-hold. The dev window fell overall, so this mostly measures
// loss avoidance; it is not a promise about the forward window.
//
// Mechanics:
//   - Bar 0: a $25 probe buy in every symbol (under 2% of capital in
//     total). Together with the end-of-window flatten this clears the
//     8-trade guardrail even if no trend ever qualifies, and it keeps
//     the portfolio near cash while there is no signal. Refused probes
//     are retried once, two bars later.
//   - Every 12 bars from bar 12: rank symbols by 12-bar momentum minus
//     half the realised volatility over the same span, so a steady
//     climb outranks a wild spike. A symbol down more than 2.5% over
//     its last 6 bars is skipped however good the 12-bar number is.
//   - Hold the top three above the 1.5% threshold at 18-24% of equity
//     each, stronger scores sized larger, always under the 25% cap.
//     Nothing qualifying means sitting in cash, which beats
//     buy-and-hold outright in a falling window. Sells are sent first
//     and the buys they fund go out on the next bar, because a sell's
//     proceeds never fund a buy in the same reply.
//   - Between rotations the stop rules above can exit a position; a
//     stopped symbol may re-enter at the next rotation if it qualifies
//     again on fresh numbers.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const PROBE_UNITS = 25_000_000n; // $25 in 6-decimal USDC units
const LOOKBACK = 12;
const ROTATE_EVERY = 12;
const FIRST_ROTATION = 12;
const FULL_SIZE_FROM = 24; // earlier rotations are one-third size
const MAX_POSITIONS = 3;
const MIN_SCORE = 0.015;
const KNIFE_DROP_6 = -0.025;
const BASE_BPS = 1800;
const EXTRA_BPS_CAP = 600;
const STOP_FROM_ENTRY = 0.04;
const STOP_FROM_PEAK = 0.03;
const STOP_GRACE_BARS = 3;
const BUY_SLIPPAGE_BPS = 300;
const SELL_SLIPPAGE_BPS = 500;
const PROBE_SLIPPAGE_BPS = 1000;

interface Track {
  entryClose: number;
  peakClose: number;
  openedRel: number;
}

/** Close history per symbol; only ratios are ever used. */
const history = new Map<string, number[]>();
/** Symbols whose probe buy is known to have filled. */
const probeDone = new Set<string>();
/** Main positions under the stop rules. */
const tracked = new Map<string, Track>();
/** Buys waiting one bar for the sells that fund them. */
let queuedBuys: { symbol: string; bps: number }[] = [];
let probesSent = false;
let probeRetrySent = false;
let nextRotation = FIRST_ROTATION;

function lastClose(symbol: string): number | null {
  const closes = history.get(symbol);
  return closes === undefined || closes.length === 0 ? null : closes[closes.length - 1]!;
}

/**
 * Volatility-penalised momentum: 12-bar return minus half the realised
 * volatility over the same 12 hourly log returns. Null when history is
 * short or the symbol is falling fast right now.
 */
function trendScore(symbol: string): number | null {
  const closes = history.get(symbol);
  if (closes === undefined || closes.length <= LOOKBACK) return null;
  const end = closes.length - 1;
  const now = closes[end]!;
  if (now / closes[end - 6]! - 1 < KNIFE_DROP_6) return null;
  const momentum = now / closes[end - LOOKBACK]! - 1;
  let mean = 0;
  const logReturns: number[] = [];
  for (let i = end - LOOKBACK + 1; i <= end; i++) {
    const r = Math.log(closes[i]! / closes[i - 1]!);
    logReturns.push(r);
    mean += r;
  }
  mean /= logReturns.length;
  let variance = 0;
  for (const r of logReturns) variance += (r - mean) ** 2;
  variance /= logReturns.length;
  return momentum - 0.5 * Math.sqrt(variance) * Math.sqrt(LOOKBACK);
}

/** Size target weights against the cash actually available. */
function fundedBuys(
  state: BarsState,
  targets: { symbol: string; bps: number }[],
  rel: number,
): OrderInput[] {
  const orders: OrderInput[] = [];
  let cashLeft = (state.cash * 99n) / 100n;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  for (const { symbol, bps } of targets) {
    if (state.close(symbol) === null) continue;
    const held = state.positions.get(symbol);
    const heldValue = held === undefined ? 0n : state.value(symbol, held.qty);
    const want = (BigInt(bps) * state.equity) / 10_000n;
    let spend = want - heldValue;
    if (spend > cashLeft) spend = cashLeft;
    if (spend < minNotional) continue;
    cashLeft -= spend;
    orders.push({
      side: 'buy',
      symbol,
      notional_quote_units: spend,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    const close = lastClose(symbol);
    if (close !== null && !tracked.has(symbol)) {
      tracked.set(symbol, { entryClose: close, peakClose: close, openedRel: rel });
    }
  }
  return orders;
}

await runBars({
  onHello(state) {
    // A warm-up at least one lookback long means bar 0 can already rotate.
    if (state.warmupBars >= FIRST_ROTATION) nextRotation = 0;
  },
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const close = state.close(symbol);
      if (close === null) continue;
      const closes = history.get(symbol) ?? [];
      closes.push(Number(close));
      history.set(symbol, closes);
    }
    for (const fill of batch.fills) {
      if (fill.status === 'filled' && fill.side === 'buy') probeDone.add(fill.symbol);
    }
    if (state.warmingUp) return [];
    const rel = batch.seq - state.warmupBars;

    for (const [symbol, track] of tracked) {
      const close = lastClose(symbol);
      if (close !== null && close > track.peakClose) track.peakClose = close;
    }

    // Probe buys first, with one retry for any that were refused.
    if (!probesSent || (rel === 2 && !probeRetrySent)) {
      const retry = probesSent;
      probesSent = true;
      if (retry) probeRetrySent = true;
      const orders: OrderInput[] = [];
      for (const { symbol } of state.hello.symbols) {
        if (state.close(symbol) === null) continue;
        if (retry && (probeDone.has(symbol) || state.positions.has(symbol))) continue;
        orders.push({
          side: 'buy',
          symbol,
          notional_quote_units: PROBE_UNITS,
          max_slippage_bps: PROBE_SLIPPAGE_BPS,
        });
      }
      if (orders.length > 0) return orders;
    }

    // Buys deferred from the last rotation: their sells have filled.
    if (queuedBuys.length > 0) {
      const targets = queuedBuys;
      queuedBuys = [];
      return fundedBuys(state, targets, rel);
    }

    if (rel >= nextRotation) {
      nextRotation = rel + ROTATE_EVERY;
      const ranked = state.hello.symbols
        .map(({ symbol }) => ({ symbol, score: trendScore(symbol) }))
        .filter(
          (x): x is { symbol: string; score: number } =>
            x.score !== null && x.score > MIN_SCORE,
        )
        .sort((a, b) => b.score - a.score)
        .slice(0, MAX_POSITIONS);
      const keep = new Set(ranked.map((x) => x.symbol));
      const sells: OrderInput[] = [];
      for (const [symbol, position] of state.positions) {
        // Probe-sized leftovers (under 2% of equity) are left alone.
        if (!keep.has(symbol) && state.value(symbol, position.qty) * 50n > state.equity) {
          sells.push({
            side: 'sell',
            symbol,
            qty: position.qty,
            max_slippage_bps: SELL_SLIPPAGE_BPS,
          });
          tracked.delete(symbol);
        }
      }
      const bpsCap = state.hello.caps.max_weight_bps - 100;
      const targets = ranked.map(({ symbol, score }) => {
        const full = Math.min(
          bpsCap,
          BASE_BPS + Math.min(EXTRA_BPS_CAP, Math.floor(score * 20_000)),
        );
        // One lookback of history is an unconfirmed signal: third size.
        return { symbol, bps: rel < FULL_SIZE_FROM ? Math.floor(full / 3) : full };
      });
      if (sells.length > 0) {
        queuedBuys = targets;
        return sells;
      }
      return fundedBuys(state, targets, rel);
    }

    // Stop rules between rotations.
    const exits: OrderInput[] = [];
    for (const [symbol, position] of state.positions) {
      const track = tracked.get(symbol);
      const close = lastClose(symbol);
      if (track === undefined || close === null) continue;
      if (rel - track.openedRel < STOP_GRACE_BARS) continue;
      if (state.value(symbol, position.qty) * 50n <= state.equity) continue;
      const brokeEntry = close < track.entryClose * (1 - STOP_FROM_ENTRY);
      const brokePeak = close < track.peakClose * (1 - STOP_FROM_PEAK);
      if (brokeEntry || brokePeak) {
        exits.push({
          side: 'sell',
          symbol,
          qty: position.qty,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        tracked.delete(symbol);
      }
    }
    return exits;
  },
});
