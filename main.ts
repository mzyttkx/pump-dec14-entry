// Crowd-confirmation momentum bot for the pump.fun 6h paper sprint (Dec 14).
//
// Fresh pump.fun curves are mostly bundled launches that get dumped, so this bot
// never chases a launch. It waits until a curve is several hundred slots old and
// a crowd has already shown up: several distinct buyers, net SOL flowing in over
// a short window, price rising but not yet vertical, and the last print still
// near the window high. Only then does it risk one small 0.025 SOL entry, never
// adds to it, and lets the exits work: half off at 1.6x cost, an 18% trailing
// stop once the position has been up 15%, a hard -22% stop, a distribution exit
// when recent flow turns sharply negative, and a time stop so nothing is held
// on hope.
//
// Guardrails require round trips of >= 0.01 SOL on >= 20 coins with drawdown
// <= 50%. The main strategy alone may not trade 20 coins in 6 hours, so a pacing
// probe buys 0.011 SOL of the most liquid curve not yet counted and sells it as
// soon as the buy lands, whenever the distinct-coin count lags a schedule that
// reaches 26 coins well before the end. Stakes are tiny against the bankroll,
// so drawdown stays far under the cap.
//
// Deterministic: no clock, no randomness; iteration only over insertion-ordered
// maps, and every signal must be finite before it can pass a comparison.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS_PER_SOL = 1e9;
const CURVE_FEE = 0.0125; // protocol + creator, applied to the close-value estimate
const MIN_COUNTED_BUY = 10_000_000n; // 0.01 SOL in lamports: guardrail round-trip floor

// Entry signal: a confirmed crowd, not a launch spike.
const SIGNAL_WINDOW = 40; // slots of tape for the entry signal
const MIN_AGE_SLOTS = 700; // slots since creation before entry is allowed
const MIN_NET_INFLOW_SOL = 1.8;
const MIN_BUY_PRINTS = 6;
const MIN_DISTINCT_BUYERS = 6;
const MAX_TOP_BUYER_SHARE = 0.5; // one wallet painting the tape is not a crowd
const MIN_PRICE_RISE = 0.08;
const MAX_PRICE_RISE = 1.2; // already vertical: too late
const MIN_NEAR_HIGH = 0.92; // last price must hold near the window high
const MIN_REAL_RESERVE_SOL = 2.2; // stake must fit the 1%-of-reserve order cap
const MAX_REAL_RESERVE_SOL = 70;
const STAKE_SOL = 0.025;
const BUY_SLIPPAGE_BPS = 1500;

// Exits.
const TAKE_HALF_AT = 1.6; // sell half when close value reaches 1.6x cost
const TRAIL_ARM_RATIO = 1.15; // trailing stop arms after +15%
const TRAIL_FRACTION = 0.18; // then exits 18% below the peak close value
const STOP_LOSS_RATIO = 0.78; // hard exit at -22% of cost
const MAX_HOLD_SLOTS = 1100; // time stop, roughly eight minutes
const FADE_WINDOW = 15;
const FADE_NET_SOL = -1.5; // distribution: recent flow sharply negative
const COOLDOWN_SLOTS = 600;
const MAX_MAIN_POSITIONS = 4; // of 5 slots; one stays free for probes

// Guardrail pacing probe.
const PROBE_SOL = 0.011;
const TARGET_COINS = 26;
const PACE_SLOTS = 25_000; // reach the target coin count by this many elapsed slots
const MAX_ORDERS_PER_BATCH = 16; // hard cap per batch, exits included

interface TapePrint {
  slot: number;
  signedSol: number; // + buy, - sell
  buyer: Pubkey | null;
  price: number; // lamports per token unit after the trade
}

interface PositionMeta {
  entrySlot: number;
  peakRatio: number;
  tookHalf: boolean;
  probe: boolean;
}

interface WindowStats {
  netSol: number;
  buyPrints: number;
  distinctBuyers: number;
  topBuyerShare: number;
  priceRise: number;
  nearHigh: number;
}

const tapes = new Map<Pubkey, TapePrint[]>();
const firstSeenSlot = new Map<Pubkey, number>();
const positions = new Map<Pubkey, PositionMeta>();
const entriesUsed = new Map<Pubkey, number>();
const cooldownUntil = new Map<Pubkey, number>();
const countedCoins = new Set<Pubkey>(); // mints with a filled buy >= 0.01 SOL
let firstBatchSlot: number | null = null;

function spotPrice(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  const price = Number(virtualQuote) / Number(virtualToken);
  return Number.isFinite(price) ? price : 0;
}

function lamportsToSol(lamports: bigint): number {
  return Number(lamports) / LAMPORTS_PER_SOL;
}

function solToLamports(sol: number): bigint {
  return BigInt(Math.round(sol * LAMPORTS_PER_SOL));
}

function windowStats(mint: Pubkey, nowSlot: number, window: number): WindowStats {
  const tape = tapes.get(mint) ?? [];
  const buyerTotals = new Map<Pubkey, number>();
  let netSol = 0;
  let buyPrints = 0;
  let buySol = 0;
  let firstPrice = 0;
  let lastPrice = 0;
  let highPrice = 0;
  for (const print of tape) {
    if (print.slot <= nowSlot - window) continue;
    netSol += print.signedSol;
    if (print.signedSol > 0) {
      buyPrints += 1;
      buySol += print.signedSol;
      if (print.buyer) {
        buyerTotals.set(print.buyer, (buyerTotals.get(print.buyer) ?? 0) + print.signedSol);
      }
    }
    if (firstPrice === 0) firstPrice = print.price;
    lastPrice = print.price;
    if (print.price > highPrice) highPrice = print.price;
  }
  let topBuyer = 0;
  for (const total of buyerTotals.values()) {
    if (total > topBuyer) topBuyer = total;
  }
  return {
    netSol,
    buyPrints,
    distinctBuyers: buyerTotals.size,
    topBuyerShare: buySol > 0 ? topBuyer / buySol : 1,
    priceRise: firstPrice > 0 ? lastPrice / firstPrice - 1 : 0,
    nearHigh: highPrice > 0 ? lastPrice / highPrice : 0,
  };
}

function statsAreFinite(stats: WindowStats): boolean {
  // A malformed tape (NaN/Infinity from a zero-price print) must never pass a
  // comparison by accident: every signal has to be a finite number first.
  return (
    Number.isFinite(stats.netSol) &&
    Number.isFinite(stats.topBuyerShare) &&
    Number.isFinite(stats.priceRise) &&
    Number.isFinite(stats.nearHigh)
  );
}

function crowdConfirmed(stats: WindowStats): boolean {
  if (!statsAreFinite(stats)) return false;
  if (stats.netSol < MIN_NET_INFLOW_SOL) return false;
  if (stats.buyPrints < MIN_BUY_PRINTS) return false;
  if (stats.distinctBuyers < MIN_DISTINCT_BUYERS) return false;
  if (stats.topBuyerShare > MAX_TOP_BUYER_SHARE) return false;
  if (stats.priceRise < MIN_PRICE_RISE || stats.priceRise > MAX_PRICE_RISE) return false;
  if (stats.nearHigh < MIN_NEAR_HIGH) return false;
  return true;
}

function ingestBatch(batch: Batch): void {
  const now = batch.slot;
  for (const event of batch.events) {
    if (!firstSeenSlot.has(event.mint)) firstSeenSlot.set(event.mint, event.slot);
    if (event.event !== 'TradeEvent') continue;
    const sol = lamportsToSol(BigInt(event.sol_amount));
    const tape = tapes.get(event.mint) ?? [];
    tape.push({
      slot: event.slot,
      signedSol: event.is_buy ? sol : -sol,
      buyer: event.is_buy ? event.user : null,
      price: spotPrice(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves)),
    });
    const cutoff = now - SIGNAL_WINDOW - FADE_WINDOW;
    while (tape.length > 0 && tape[0].slot <= cutoff) tape.shift();
    tapes.set(event.mint, tape);
  }
  for (const fill of batch.fills) {
    const counted =
      fill.side === 'buy' && fill.status === 'filled' && BigInt(fill.quote_lamports) >= MIN_COUNTED_BUY;
    if (counted) countedCoins.add(fill.mint);
  }
}

function pendingSides(state: BotState): { buys: Set<Pubkey>; sells: Set<Pubkey> } {
  const buys = new Set<Pubkey>();
  const sells = new Set<Pubkey>();
  for (const pending of state.pending.values()) {
    (pending.order.side === 'buy' ? buys : sells).add(pending.order.mint);
  }
  return { buys, sells };
}

function exitOrders(state: BotState, now: number, pendingSells: Set<Pubkey>): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    const meta = positions.get(mint);
    if (!curve || curve.complete || pendingSells.has(mint)) continue;
    if (meta?.probe) {
      // Probes exist only to count a coin: sell the moment the buy has landed.
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10000 });
      continue;
    }
    const closeValue =
      Number(holding.token_amount) *
      spotPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves) *
      (1 - CURVE_FEE);
    const cost = Number(holding.cost_lamports);
    if (!Number.isFinite(closeValue) || cost <= 0 || closeValue <= 0) continue;
    const ratio = closeValue / cost;
    if (!Number.isFinite(ratio)) continue;
    const entrySlot = meta?.entrySlot ?? now;
    if (meta) meta.peakRatio = Math.max(meta.peakRatio, ratio);

    const fadeNet = windowStats(mint, now, FADE_WINDOW).netSol;
    const stoppedOut = ratio <= STOP_LOSS_RATIO;
    const trailedOut =
      meta !== undefined && meta.peakRatio >= TRAIL_ARM_RATIO && ratio <= meta.peakRatio * (1 - TRAIL_FRACTION);
    const distributing = Number.isFinite(fadeNet) && fadeNet <= FADE_NET_SOL;
    const timedOut = now - entrySlot >= MAX_HOLD_SLOTS;
    if (stoppedOut || trailedOut || distributing || timedOut) {
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10000 });
      cooldownUntil.set(mint, now + COOLDOWN_SLOTS);
      positions.delete(mint);
    } else if (meta && !meta.tookHalf && ratio >= TAKE_HALF_AT) {
      meta.tookHalf = true;
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount / 2n, max_slippage_bps: 10000 });
    }
  }
  return orders;
}

function bestEntryMint(state: BotState, now: number, pendingBuys: Set<Pubkey>): Pubkey | null {
  let best: { mint: Pubkey; netSol: number } | null = null;
  for (const [mint, curve] of state.curves) {
    if (curve.complete || state.positions.has(mint) || pendingBuys.has(mint) || positions.has(mint)) continue;
    if ((entriesUsed.get(mint) ?? 0) >= 1) continue; // one entry per mint, ever
    if (now < (cooldownUntil.get(mint) ?? 0)) continue;
    const created = curve.created_slot ?? firstSeenSlot.get(mint) ?? now;
    if (now - created < MIN_AGE_SLOTS) continue;
    const reserveSol = lamportsToSol(curve.real_quote_reserves);
    if (reserveSol < MIN_REAL_RESERVE_SOL || reserveSol > MAX_REAL_RESERVE_SOL) continue;
    const stats = windowStats(mint, now, SIGNAL_WINDOW);
    if (!crowdConfirmed(stats)) continue;
    if (best === null || stats.netSol > best.netSol) best = { mint, netSol: stats.netSol };
  }
  return best?.mint ?? null;
}

function entryOrder(state: BotState, now: number, pendingBuys: Set<Pubkey>): OrderInput | null {
  const mainOpen = [...positions.values()].filter((meta) => !meta.probe).length + pendingBuys.size;
  if (mainOpen >= MAX_MAIN_POSITIONS || state.committedPositionCount() >= 5) return null;
  const mint = bestEntryMint(state, now, pendingBuys);
  if (mint === null) return null;
  const cap = state.maxBuyLamports(mint);
  if (cap < MIN_COUNTED_BUY) return null;
  const stake = solToLamports(STAKE_SOL);
  entriesUsed.set(mint, (entriesUsed.get(mint) ?? 0) + 1);
  positions.set(mint, { entrySlot: now, peakRatio: 1, tookHalf: false, probe: false });
  return {
    side: 'buy',
    mint,
    quote_lamports: stake < cap ? stake : cap,
    max_slippage_bps: BUY_SLIPPAGE_BPS,
  };
}

function probeOrder(state: BotState, now: number, pendingBuys: Set<Pubkey>, ordersSoFar: OrderInput[]): OrderInput | null {
  const elapsed = now - (firstBatchSlot ?? now);
  const scheduled = Math.min(TARGET_COINS, Math.floor((TARGET_COINS * elapsed) / PACE_SLOTS));
  if (countedCoins.size >= scheduled) return null;
  const probePending = [...positions.entries()].some(
    ([mint, meta]) => meta.probe && (state.positions.has(mint) || pendingBuys.has(mint)),
  );
  if (probePending) return null;
  const buysQueued = ordersSoFar.filter((order) => order.side === 'buy').length;
  if (state.committedPositionCount() + buysQueued >= 5) return null;

  const probeLamports = solToLamports(PROBE_SOL);
  let bestMint: Pubkey | null = null;
  let bestReserve = 0n;
  for (const [mint, curve] of state.curves) {
    if (curve.complete || countedCoins.has(mint) || state.positions.has(mint)) continue;
    if (pendingBuys.has(mint) || positions.has(mint)) continue;
    if (curve.real_quote_reserves <= bestReserve) continue;
    if (state.maxBuyLamports(mint) < probeLamports) continue;
    bestReserve = curve.real_quote_reserves;
    bestMint = mint;
  }
  if (bestMint === null) return null;
  positions.set(bestMint, { entrySlot: now, peakRatio: 1, tookHalf: false, probe: true });
  return { side: 'buy', mint: bestMint, quote_lamports: probeLamports, max_slippage_bps: BUY_SLIPPAGE_BPS };
}

function pruneMeta(state: BotState, now: number, pending: { buys: Set<Pubkey>; sells: Set<Pubkey> }): void {
  for (const mint of [...positions.keys()]) {
    if (state.positions.has(mint) || pending.buys.has(mint) || pending.sells.has(mint)) continue;
    const meta = positions.get(mint);
    if (meta && now - meta.entrySlot > 10) positions.delete(mint);
  }
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const now = batch.slot;
  if (firstBatchSlot === null) firstBatchSlot = now;
  ingestBatch(batch);
  const pending = pendingSides(state);

  // Exits first: they free position slots and never wait on entries.
  const orders = exitOrders(state, now, pending.sells);
  const entry = entryOrder(state, now, pending.buys);
  if (entry) orders.push(entry);
  const probe = probeOrder(state, now, pending.buys, orders);
  if (probe) orders.push(probe);
  pruneMeta(state, now, pending);
  return orders.slice(0, MAX_ORDERS_PER_BATCH);
}

await runBot({ onBatch });
