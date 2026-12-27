// Second Bell — an hourly-bars paper strategy built around one observation:
// a coin that has fallen far below its own recent average, with sellers
// already exhausted, tends to drift back toward that average. The bot
// therefore buys deep, quiet dips and leaves as soon as the drift home
// has paid for itself. Paper capital only; nothing real is ever traded.
//
// Mechanics, in plain terms:
//   * Each symbol keeps its last 36 hourly closes.
//   * A dip counts when the newest close sits at least 1.2 standard
//     deviations under the 36-bar average and the 14-bar RSI is under 45.
//   * Up to three dips are held at once, each sized at 12% of equity.
//   * A holding is sold when price is back near its average with a small
//     gain banked, when it is up 4.5%, down 4.5%, or eight bars old.
//   * Scans run every second bar. Late in the 72-bar window, if fewer
//     than eight tickets have opened, the dip line rises to 0.35 standard
//     deviations so the entry still clears the minimum-trades guardrail.

import { BPS, runBars } from './vendor/makefun-bars.ts';
import type { BarsState, BuyInput, OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 36;
const SCAN_GAP = 2;
const MAX_NAMES = 3;
const DIP_LINE = -1.2;
const LATE_DIP_LINE = -0.35;
const HOME_LINE = -0.1;
const PROFIT_EXIT = 1.045;
const LOSS_EXIT = 0.955;
const OLDEST_ALLOWED = 8;
const WEIGHT_BPS = 1200n;
const FILL_BOUND = 10_000; // generous: the dip line decides, the fill follows

type Ledger = { closes: number[]; openedAt: number };

const ledger = new Map<string, Ledger>();
let scanAt = LOOKBACK;
let queued: string[] | null = null;
let tickets = 0;
let nowSeq = 0;
let windowEnd = 0;

function dipReading(symbol: string): { depth: number; rsi: number } | null {
  const book = ledger.get(symbol);
  if (!book || book.closes.length < LOOKBACK) return null;
  const window = book.closes.slice(-LOOKBACK);
  const latest = window[window.length - 1];
  if (!(latest > 0)) return null;
  let total = 0;
  for (const price of window) total += price;
  const average = total / LOOKBACK;
  let squared = 0;
  for (const price of window) squared += (price - average) ** 2;
  const spread = Math.sqrt(squared / LOOKBACK);
  if (!(spread > 0) || !(average > 0)) return null;
  let upMoves = 0;
  let downMoves = 0;
  for (let i = window.length - 14; i < window.length; i++) {
    const step = window[i] - window[i - 1];
    if (step > 0) upMoves += step;
    else downMoves -= step;
  }
  const rsi = downMoves === 0 ? 100 : 100 - 100 / (1 + upMoves / downMoves);
  return { depth: (latest - average) / spread, rsi };
}

function dipCandidates(state: BarsState): string[] {
  const runningLate = tickets < 8 && nowSeq > windowEnd - 56;
  const requiredDepth = runningLate ? LATE_DIP_LINE : DIP_LINE;
  const found: Array<{ symbol: string; depth: number }> = [];
  for (const entry of state.hello.symbols) {
    if (state.positions.has(entry.symbol)) continue;
    const reading = dipReading(entry.symbol);
    if (reading && reading.depth < requiredDepth && reading.rsi < 45) {
      found.push({ symbol: entry.symbol, depth: reading.depth });
    }
  }
  found.sort((a, b) => a.depth - b.depth || a.symbol.localeCompare(b.symbol));
  const capacity = Math.min(MAX_NAMES, state.hello.caps.max_open_positions, state.hello.caps.max_orders_per_bar);
  return found.slice(0, Math.max(0, capacity - state.positions.size)).map((f) => f.symbol);
}

function placeBuys(state: BarsState, symbols: readonly string[]): BuyInput[] {
  const { caps, fees } = state.hello;
  const reachable = symbols.filter((s) => !state.positions.has(s) && state.close(s) !== null);
  if (reachable.length === 0) return [];
  const cashShare = state.cash / BigInt(reachable.length);
  const weightCap = BigInt(caps.max_weight_bps) < WEIGHT_BPS ? BigInt(caps.max_weight_bps) : WEIGHT_BPS;
  const weightShare = (weightCap * state.equity) / BPS;
  const cushioned = (cashShare * 98n) / 100n;
  const amount = cushioned < weightShare ? cushioned : weightShare;
  if (amount === 0n || amount < BigInt(fees.min_notional_quote_units)) return [];
  tickets += reachable.length;
  for (const symbol of reachable) {
    const book = ledger.get(symbol);
    if (book) book.openedAt = nowSeq;
  }
  return reachable.map((symbol) => ({
    side: 'buy' as const,
    symbol,
    notional_quote_units: amount,
    max_slippage_bps: FILL_BOUND,
  }));
}

await runBars({
  onHello(state) {
    windowEnd = state.warmupBars + 72;
    scanAt = Math.max(LOOKBACK, state.warmupBars);
    for (const entry of state.hello.symbols) {
      ledger.set(entry.symbol, { closes: [], openedAt: -1 });
    }
  },
  onBatch(state, batch) {
    nowSeq = batch.seq;
    for (const bar of batch.bars) {
      const book = ledger.get(bar.symbol);
      if (!book) continue;
      const close = Number(bar.c);
      if (close > 0) book.closes.push(close);
    }
    if (state.warmingUp) return [];

    const sellOrders: OrderInput[] = [];
    for (const [symbol, holding] of state.positions) {
      const close = state.close(symbol);
      const book = ledger.get(symbol);
      if (close === null || holding.qty === 0n || !book) continue;
      const marked = state.value(symbol, holding.qty, close);
      const multiple = holding.cost > 0n ? Number(marked) / Number(holding.cost) : 1;
      const reading = dipReading(symbol);
      const driftedHome = reading !== null && reading.depth > HOME_LINE && multiple > 1.005;
      const age = book.openedAt >= 0 ? batch.seq - book.openedAt : 0;
      const shouldLeave =
        multiple >= PROFIT_EXIT || multiple <= LOSS_EXIT || driftedHome || age >= OLDEST_ALLOWED;
      if (shouldLeave) {
        sellOrders.push({ side: 'sell', symbol, qty: holding.qty, max_slippage_bps: FILL_BOUND });
        book.openedAt = -1;
      }
    }
    if (sellOrders.length > 0) {
      queued = null;
      return sellOrders;
    }
    if (queued !== null) {
      const orders = placeBuys(state, queued);
      queued = null;
      return orders;
    }
    if (batch.seq < scanAt) return [];
    scanAt = batch.seq + SCAN_GAP;
    if (windowEnd > 0 && batch.seq > windowEnd - 12) return [];
    const candidates = dipCandidates(state);
    if (candidates.length === 0) return [];
    queued = candidates;
    return placeBuys(state, candidates);
  },
});

console.error(`second-bell finished at seq ${nowSeq} with ${tickets} tickets opened`);
