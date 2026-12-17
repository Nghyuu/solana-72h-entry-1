// Solana hourly trend bot for agent-fun/bars-replay/v1.
//
// Idea, in plain terms: this market falls hard and rallies fast, and the
// entry only pays if it finishes ahead of plain buy-and-hold, so the bot
// spends most weak hours in cash and only owns coins that are already
// trending up. Each bar it keeps every symbol's closes, two exponential
// averages (a quick 4-bar one and a slower 14-bar one) and a blended
// momentum score from the 6/12/18-bar returns. A coin may be bought only
// when its quick average sits above the slow one, its close is above the
// slow average, and its 18-bar return is positive; among the coins that
// pass, only the three strongest scores are held (five when market breadth
// is strong: at least 70% of the universe above its slow average and the
// median 18-bar return over +0.8%, which is when being under-invested is
// the bigger risk). Position size grows with the score, from 14% of equity
// up to a 24% cap that stays inside the 25% weight limit, and total
// exposure is capped by breadth so a lone green coin in a red market gets
// only a small slice of the book.
//
// Exits are checked every bar, entries only every second bar, which keeps
// fee churn down: a holding is sold in full when it closes back under its
// slow average with negative momentum, when its 18-bar return drops below
// -0.4%, when it falls 5% from the best close seen since entry, or when it
// is 4% under its entry price. Sells and buys never share a reply, because
// a sell's proceeds cannot fund a buy decided on the same bar; the freed
// cash is spent from the next bar on. Orders fill at the next bar's open,
// so the slippage bound is set wide (25%) to avoid refusals on gap moves;
// the bound is a refusal threshold, not a cost. Everything is a pure
// function of the bars and fills received: no clock, no randomness, no
// network, so two runs over the same window emit identical orders.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const FAST_SPAN = 4;
const SLOW_SPAN = 14;
const MOMENTUM_BARS = 18;
const MIN_HISTORY = 5;
const ENTRY_EVERY = 2;
const HOLD_SLOTS = 3;
const HOLD_SLOTS_STRONG = 5;
const WEIGHT_CAP = 0.24;
const WEIGHT_FLOOR = 0.14;
const WEIGHT_FLOOR_STRONG = 0.19;
const MOMENTUM_MIN = 0.001;
const EXIT_MOMENTUM = -0.004;
const SLOW_BUFFER = 0.002;
const TRAILING_DROP = 0.05;
const ENTRY_STOP = 0.04;
const OVERHEATED_6 = 0.09;
const SLIPPAGE_BOUND_BPS = 2500;

interface Track {
  closes: number[];
  fast: number;
  slow: number;
  entryPrice: number;
  peakClose: number;
}

const tracks = new Map<string, Track>();
let filledTrades = 0;

function trackFor(symbol: string): Track {
  let track = tracks.get(symbol);
  if (track === undefined) {
    track = { closes: [], fast: 0, slow: 0, entryPrice: 0, peakClose: 0 };
    tracks.set(symbol, track);
  }
  return track;
}

/** Close as a plain number in USDC, using the symbol's price scale. */
function closeUsdc(state: BarsState, symbol: string): number | null {
  const raw = state.close(symbol);
  const meta = state.symbols.get(symbol);
  if (raw === null || meta === undefined) return null;
  return Number(raw) / 10 ** meta.price_scale;
}

/** Return over the last `bars` closes (shorter while history is young). */
function trailingReturn(track: Track, bars: number): number {
  const closes = track.closes;
  const back = Math.min(bars, closes.length - 1);
  if (back <= 0) return 0;
  const then = closes[closes.length - 1 - back]!;
  const now = closes[closes.length - 1]!;
  return then > 0 ? now / then - 1 : 0;
}

/** Blended momentum: recent hours count most, the 18-bar leg confirms. */
function momentumScore(track: Track): number {
  return (
    0.45 * trailingReturn(track, 6) +
    0.35 * trailingReturn(track, 12) +
    0.2 * trailingReturn(track, MOMENTUM_BARS)
  );
}

function foldBatch(state: BarsState, fills: readonly { symbol: string; side: string; status: string; price: string }[]): void {
  for (const fill of fills) {
    if (fill.status !== 'filled') continue;
    filledTrades += 1;
    const meta = state.symbols.get(fill.symbol);
    if (meta === undefined) continue;
    const track = trackFor(fill.symbol);
    const price = Number(BigInt(fill.price)) / 10 ** meta.price_scale;
    if (fill.side === 'buy') {
      const held = state.positions.get(fill.symbol);
      if (track.entryPrice <= 0 || held === undefined) {
        track.entryPrice = price;
        track.peakClose = closeUsdc(state, fill.symbol) ?? price;
      } else {
        // A top-up blends into the average entry the account reports.
        const qty = Number(held.qty) / 10 ** meta.qty_scale;
        track.entryPrice = qty > 0 ? Number(held.cost) / 1e6 / qty : price;
      }
    } else if (!state.positions.has(fill.symbol)) {
      track.entryPrice = 0;
      track.peakClose = 0;
    }
  }
  for (const { symbol } of state.hello.symbols) {
    const close = closeUsdc(state, symbol);
    if (close === null) continue;
    const track = trackFor(symbol);
    const fastK = 2 / (FAST_SPAN + 1);
    const slowK = 2 / (SLOW_SPAN + 1);
    if (track.closes.length === 0) {
      track.fast = close;
      track.slow = close;
    } else {
      track.fast = close * fastK + track.fast * (1 - fastK);
      track.slow = close * slowK + track.slow * (1 - slowK);
    }
    track.closes.push(close);
    if (state.positions.has(symbol) && close > track.peakClose) {
      track.peakClose = close;
    }
  }
}

/** Full-exit orders for holdings whose trend has broken. */
function exitOrders(state: BarsState): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [symbol, position] of state.positions) {
    if (position.qty <= 0n) continue;
    const track = trackFor(symbol);
    const close = track.closes[track.closes.length - 1];
    if (close === undefined) continue;
    const momentum = trailingReturn(track, MOMENTUM_BARS);
    const underSlow = close < track.slow * (1 - SLOW_BUFFER) && momentum < 0;
    const momentumGone = momentum < EXIT_MOMENTUM;
    const trailedOut = track.peakClose > 0 && close < track.peakClose * (1 - TRAILING_DROP);
    const stoppedOut = track.entryPrice > 0 && close < track.entryPrice * (1 - ENTRY_STOP);
    if (underSlow || momentumGone || trailedOut || stoppedOut) {
      orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: SLIPPAGE_BOUND_BPS });
    }
  }
  return orders;
}

/** Entry orders for the strongest trending symbols not already held. */
function entryOrders(state: BarsState, tradeableSeq: number): OrderInput[] {
  const symbols = state.hello.symbols.map((s) => s.symbol);
  const aboveSlow = symbols.filter((symbol) => {
    const track = trackFor(symbol);
    const close = track.closes[track.closes.length - 1];
    return close !== undefined && close > track.slow;
  }).length;
  const breadth = symbols.length > 0 ? aboveSlow / symbols.length : 0;
  const momentums = symbols
    .map((symbol) => trailingReturn(trackFor(symbol), MOMENTUM_BARS))
    .sort((a, b) => a - b);
  const medianMomentum = momentums[Math.floor(momentums.length / 2)] ?? 0;
  const strongMarket = breadth >= 0.7 && medianMomentum > 0.008;

  // The guardrail wants at least 8 trades; in a dead window where almost
  // nothing has traded by late in the run, loosen the entry bar rather
  // than finish below the minimum.
  const starved = tradeableSeq >= 36 && filledTrades < 8;
  const slots = (strongMarket ? HOLD_SLOTS_STRONG : HOLD_SLOTS) - state.positions.size;
  if (slots <= 0) return [];
  const momentumFloor = strongMarket ? 0 : starved ? -0.01 : MOMENTUM_MIN;
  const weightFloor = strongMarket ? WEIGHT_FLOOR_STRONG : WEIGHT_FLOOR;
  const exposureCap = strongMarket ? 0.97 : breadth >= 0.5 ? 0.96 : breadth >= 0.3 ? 0.62 : 0.34;

  const equity = Number(state.equity) / 1e6;
  if (equity <= 0) return [];
  let invested = 0;
  for (const [symbol, position] of state.positions) {
    invested += Number(state.value(symbol, position.qty)) / 1e6 / equity;
  }

  const candidates = symbols
    .filter((symbol) => !state.positions.has(symbol))
    .map((symbol) => ({ symbol, track: trackFor(symbol), score: momentumScore(trackFor(symbol)) }))
    .filter(({ track }) => {
      const close = track.closes[track.closes.length - 1];
      if (close === undefined) return false;
      const trending = track.fast > track.slow && close > track.slow;
      const momentumOk = trailingReturn(track, MOMENTUM_BARS) > momentumFloor;
      const notOverheated = trailingReturn(track, 6) < OVERHEATED_6;
      return (trending || starved) && momentumOk && notOverheated;
    })
    .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));

  const orders: OrderInput[] = [];
  let cashLeft = Number(state.cash) / 1e6;
  for (const { symbol, score } of candidates.slice(0, slots)) {
    if (invested >= exposureCap) break;
    const sized = Math.min(WEIGHT_CAP, Math.max(weightFloor, WEIGHT_CAP * Math.min(1, score / 0.03)));
    const weight = Math.min(sized, exposureCap - invested);
    const room = Number(state.weightRoom(symbol)) / 1e6;
    const spend = Math.min(equity * weight, cashLeft * 0.98, room);
    if (spend < 50) continue;
    orders.push({
      side: 'buy',
      symbol,
      notional_quote_units: BigInt(Math.floor(spend * 1e6)),
      max_slippage_bps: SLIPPAGE_BOUND_BPS,
    });
    invested += spend / equity;
    cashLeft -= spend;
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    foldBatch(state, batch.fills);
    if (state.warmingUp) return [];
    const tradeableSeq = batch.seq - state.warmupBars;
    const history = Math.max(...state.hello.symbols.map((s) => trackFor(s.symbol).closes.length), 0);
    if (history <= MIN_HISTORY) return [];
    const exits = exitOrders(state);
    if (exits.length > 0) return exits;
    if (tradeableSeq % ENTRY_EVERY !== 0) return [];
    return entryOrders(state, tradeableSeq);
  },
});
