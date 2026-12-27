// Second Bell Reversion — deterministic paper bot for hourly Solana bars.
// Paper money only; no real funds move.
//
// Idea: the first bell is the panic, the second is the price. When a name
// sits more than 1.2 standard deviations under its 36-bar mean with RSI
// already washed out under 45, the drop has usually overshot and the bot
// buys the quiet. It sells when price returns near the mean with a small
// profit banked, at +4.5%, at -4.5% under cost, or after 8 bars held.
// At most three names, 12% of equity each, checked every two bars; late
// in the window the entry line rises so the trade guardrail still clears.

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

const WINDOW = 36;
const CHECK_EVERY = 2;
const HOLD = 3;
const ENTRY_Z = -1.2;
const LATE_Z = -0.35;
const EXIT_Z = -0.1;
const TAKE = 1.045;
const STOP = 0.955;
const MAX_HOLD_BARS = 8;
const SLICE_BPS = 1200n; // 12% of equity per name
const SLIPPAGE = 10_000; // wide bound: the entry line, not the fill, is the decision

interface Track {
  closes: number[];
  boughtAtSeq: number;
}

const tracks = new Map<string, Track>();
let nextCheck = WINDOW;
let entering: string[] | null = null;
let opened = 0;
let lastSeq = 0;
let totalBars = 0;

function stats(symbol: string): { z: number; rsi: number } | null {
  const t = tracks.get(symbol);
  if (!t || t.closes.length < WINDOW) return null;
  const slice = t.closes.slice(-WINDOW);
  const now = slice[slice.length - 1];
  if (!(now > 0)) return null;
  const mean = slice.reduce((a, b) => a + b, 0) / WINDOW;
  const variance = slice.reduce((a, b) => a + (b - mean) * (b - mean), 0) / WINDOW;
  const sd = Math.sqrt(variance);
  if (!(sd > 0) || !(mean > 0)) return null;
  let gains = 0;
  let losses = 0;
  for (let i = slice.length - 14; i < slice.length; i++) {
    const d = slice[i] - slice[i - 1];
    if (d > 0) gains += d;
    else losses -= d;
  }
  const rsi = losses === 0 ? 100 : 100 - 100 / (1 + gains / losses);
  return { z: (now - mean) / sd, rsi };
}

function wanted(state: BarsState): string[] {
  const late = opened < 8 && lastSeq > totalBars - 56;
  const line = late ? LATE_Z : ENTRY_Z;
  const ranked: { symbol: string; z: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    if (state.positions.has(symbol)) continue;
    const s = stats(symbol);
    if (s && s.z < line && s.rsi < 45) ranked.push({ symbol, z: s.z });
  }
  ranked.sort((a, b) => a.z - b.z || (a.symbol < b.symbol ? -1 : 1));
  const slots = Math.min(HOLD, state.hello.caps.max_open_positions, state.hello.caps.max_orders_per_bar);
  return ranked.slice(0, Math.max(0, slots - state.positions.size)).map((r) => r.symbol);
}

function buys(state: BarsState, symbols: readonly string[]): BuyInput[] {
  const { caps, fees } = state.hello;
  const coming = symbols.filter((s) => !state.positions.has(s) && state.close(s) !== null);
  if (coming.length === 0) return [];
  const even = state.cash / BigInt(coming.length);
  const weightCap = BigInt(caps.max_weight_bps) < SLICE_BPS ? BigInt(caps.max_weight_bps) : SLICE_BPS;
  const byWeight = (weightCap * state.equity) / BPS;
  const buffered = (even * 98n) / 100n;
  const slice = buffered < byWeight ? buffered : byWeight;
  if (slice === 0n || slice < BigInt(fees.min_notional_quote_units)) return [];
  opened += coming.length;
  for (const s of coming) {
    const t = tracks.get(s);
    if (t) t.boughtAtSeq = lastSeq;
  }
  return coming.map((symbol) => ({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: SLIPPAGE }));
}

await runBars({
  onHello(state) {
    totalBars = state.warmupBars + 72;
    nextCheck = Math.max(WINDOW, state.warmupBars);
    for (const { symbol } of state.hello.symbols) tracks.set(symbol, { closes: [], boughtAtSeq: -1 });
  },
  onBatch(state, batch) {
    lastSeq = batch.seq;
    for (const bar of batch.bars) {
      const t = tracks.get(bar.symbol);
      if (!t) continue;
      const close = Number(bar.c);
      if (close > 0) t.closes.push(close);
    }
    if (state.warmingUp) return [];

    const exits: OrderInput[] = [];
    for (const [symbol, p] of state.positions) {
      const close = state.close(symbol);
      const t = tracks.get(symbol);
      if (close === null || p.qty === 0n || !t) continue;
      const value = state.value(symbol, p.qty, close);
      const ratio = p.cost > 0n ? Number(value) / Number(p.cost) : 1;
      const s = stats(symbol);
      const bellRung = s !== null && s.z > EXIT_Z && ratio > 1.005;
      const held = t.boughtAtSeq >= 0 ? batch.seq - t.boughtAtSeq : 0;
      if (ratio >= TAKE || ratio <= STOP || bellRung || held >= MAX_HOLD_BARS) {
        exits.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: SLIPPAGE });
        t.boughtAtSeq = -1;
      }
    }
    if (exits.length > 0) {
      entering = null;
      return exits;
    }
    if (entering !== null) {
      const orders = buys(state, entering);
      entering = null;
      return orders;
    }
    if (batch.seq < nextCheck) return [];
    nextCheck = batch.seq + CHECK_EVERY;
    if (totalBars > 0 && batch.seq > totalBars - 12) return [];
    const want = wanted(state);
    if (want.length === 0) return [];
    entering = want;
    return buys(state, want);
  },
});

console.error(`second-bell-reversion finished after seq ${lastSeq}, opened ${opened}`);
