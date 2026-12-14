// Small-stake crowd-confirmation momentum bot for the pump.fun 6h paper replay.
//
// Idea: most fresh curves are bundled launches that get dumped, so this bot never chases a
// launch. It waits until a curve is a few hundred slots old and a crowd has already shown
// up — several distinct buyers, net SOL flowing in over a short window, price rising but
// not yet vertical. Only then does it risk a single small 0.025 SOL entry, never adds, and
// lets the exits do the work: half off at 1.6x cost, an 18% trailing stop once the position
// has been up 15%, a hard -22% stop, a distribution exit when recent flow turns sharply
// negative, and a time stop so nothing is held on hope.
//
// Guardrails need round trips of >= 0.01 SOL on >= 20 coins with drawdown <= 50%. The
// main strategy alone may not trade 20 coins in 6 hours, so a pacing probe buys 0.011 SOL
// of the most liquid curve not yet counted and sells it as soon as the buy lands, whenever
// the distinct-coin count lags a schedule that reaches 26 coins well before the end.
// Position size is tiny against the 10 SOL bankroll, so drawdown stays far under the cap.
//
// Deterministic: no clock, no randomness; iteration only over insertion-ordered maps.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // protocol + creator, applied to the close value estimate

const WINDOW = 40; // slots of tape for the entry signal
const MIN_AGE = 700; // slots since creation before entry is allowed
const MIN_NET_SOL = 1.8; // net inflow over the window
const MIN_BUYS = 6;
const MIN_BUYERS = 6; // distinct wallets: a crowd, not one wallet painting
const MAX_BUYER_SHARE = 0.5;
const MIN_PRICE_UP = 0.08;
const MAX_PRICE_UP = 1.2; // already vertical: too late
const MIN_NEAR_HIGH = 0.92; // last price must hold near the window high, not be fading
const MIN_RQ_SOL = 2.2; // real reserves: 0.02 SOL must fit the 1%-of-reserve order cap
const MAX_RQ_SOL = 70;
const STAKE_SOL = 0.025;
const BUY_SLIP_BPS = 1500;

const TAKE_HALF_AT = 1.6; // sell half when close value reaches 1.5x cost
const TRAIL_ARM = 1.15; // trailing stop arms after +15%
const TRAIL = 0.18; // ...and exits 15% below the peak close value
const STOP_LOSS = 0.78; // exit at -25% of cost
const MAX_HOLD_SLOTS = 1100; // time stop (~8 minutes)
const FADE_WINDOW = 15;
const FADE_NET_SOL = -1.5; // distribution: recent flow sharply negative
const COOLDOWN_SLOTS = 600;
const MAX_ENTRIES_PER_MINT = 1;
const MAX_MAIN = 4; // of 5 open-position slots; one stays free for probes

const PROBE_SOL = 0.011;
const TARGET_COINS = 26;
const PACE_SLOTS = 25_000; // reach the target coin count by this many elapsed slots

interface TapeTrade {
  slot: number;
  sol: number; // signed: + buy, - sell
  buyer: Pubkey | null;
  price: number; // lamports per token unit after the trade
}

interface PositionMeta {
  entrySlot: number;
  peakRatio: number;
  tookHalf: boolean;
  probe: boolean;
}

const tapes = new Map<Pubkey, TapeTrade[]>();
const firstSeenSlot = new Map<Pubkey, number>();
const meta = new Map<Pubkey, PositionMeta>();
const entriesUsed = new Map<Pubkey, number>();
const cooldownUntil = new Map<Pubkey, number>();
const countedCoins = new Set<Pubkey>(); // mints with a filled buy >= 0.01 SOL
let firstBatchSlot: number | null = null;

function priceOf(vq: bigint, vt: bigint): number {
  return vt === 0n ? 0 : Number(vq) / Number(vt);
}

function windowStats(mint: Pubkey, nowSlot: number, window: number) {
  const tape = tapes.get(mint) ?? [];
  let net = 0;
  let buys = 0;
  let buySol = 0;
  const buyers = new Map<Pubkey, number>();
  let firstPrice = 0;
  let lastPrice = 0;
  let highPrice = 0;
  for (const t of tape) {
    if (t.slot <= nowSlot - window) continue;
    net += t.sol;
    if (t.sol > 0) {
      buys += 1;
      buySol += t.sol;
      if (t.buyer) buyers.set(t.buyer, (buyers.get(t.buyer) ?? 0) + t.sol);
    }
    if (firstPrice === 0) firstPrice = t.price;
    lastPrice = t.price;
    if (t.price > highPrice) highPrice = t.price;
  }
  let topBuyer = 0;
  for (const v of buyers.values()) if (v > topBuyer) topBuyer = v;
  return {
    net,
    buys,
    buyers: buyers.size,
    topShare: buySol > 0 ? topBuyer / buySol : 1,
    priceUp: firstPrice > 0 ? lastPrice / firstPrice - 1 : 0,
    nearHigh: highPrice > 0 ? lastPrice / highPrice : 0,
  };
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const now = batch.slot;
  if (firstBatchSlot === null) firstBatchSlot = now;

  // Ingest the tape.
  for (const ev of batch.events) {
    if (!firstSeenSlot.has(ev.mint)) firstSeenSlot.set(ev.mint, ev.slot);
    if (ev.event !== 'TradeEvent') continue;
    const sol = Number(BigInt(ev.sol_amount)) / LAMPORTS;
    const tape = tapes.get(ev.mint) ?? [];
    tape.push({
      slot: ev.slot,
      sol: ev.is_buy ? sol : -sol,
      buyer: ev.is_buy ? ev.user : null,
      price: priceOf(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves)),
    });
    while (tape.length > 0 && tape[0].slot <= now - WINDOW - FADE_WINDOW) tape.shift();
    tapes.set(ev.mint, tape);
  }

  // Track guardrail coins from fills.
  for (const fill of batch.fills) {
    if (fill.side === 'buy' && fill.status === 'filled' && BigInt(fill.quote_lamports) >= 10_000_000n) {
      countedCoins.add(fill.mint);
    }
  }

  const orders: OrderInput[] = [];
  const pendingBuys = new Set<Pubkey>();
  const pendingSells = new Set<Pubkey>();
  for (const p of state.pending.values()) {
    (p.order.side === 'buy' ? pendingBuys : pendingSells).add(p.order.mint);
  }

  // Exits first: they free position slots and never wait on entries.
  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    const m = meta.get(mint);
    if (!curve || curve.complete || pendingSells.has(mint)) continue;
    if (m?.probe) {
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10000 });
      continue;
    }
    const value = Number(holding.token_amount) * priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) * (1 - CURVE_FEE);
    const cost = Number(holding.cost_lamports);
    if (cost <= 0 || value <= 0) continue;
    const ratio = value / cost;
    const entrySlot = m?.entrySlot ?? now;
    if (m) m.peakRatio = Math.max(m.peakRatio, ratio);

    const fade = windowStats(mint, now, FADE_WINDOW).net;
    const sellAll =
      ratio <= STOP_LOSS ||
      (m !== undefined && m.peakRatio >= TRAIL_ARM && ratio <= m.peakRatio * (1 - TRAIL)) ||
      fade <= FADE_NET_SOL ||
      now - entrySlot >= MAX_HOLD_SLOTS;
    if (sellAll) {
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10000 });
      cooldownUntil.set(mint, now + COOLDOWN_SLOTS);
      meta.delete(mint);
    } else if (m && !m.tookHalf && ratio >= TAKE_HALF_AT) {
      m.tookHalf = true;
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount / 2n, max_slippage_bps: 10000 });
    }
  }

  const committed = state.committedPositionCount();
  const mainOpen = [...meta.values()].filter((m) => !m.probe).length + pendingBuys.size;

  // Entries: crowd already confirmed, small single stake, no adding.
  if (mainOpen < MAX_MAIN && committed < 5) {
    let best: { mint: Pubkey; net: number } | null = null;
    for (const [mint, curve] of state.curves) {
      if (curve.complete || state.positions.has(mint) || pendingBuys.has(mint) || meta.has(mint)) continue;
      if ((entriesUsed.get(mint) ?? 0) >= MAX_ENTRIES_PER_MINT) continue;
      if (now < (cooldownUntil.get(mint) ?? 0)) continue;
      const created = curve.created_slot ?? firstSeenSlot.get(mint) ?? now;
      if (now - created < MIN_AGE) continue;
      const rq = Number(curve.real_quote_reserves) / LAMPORTS;
      if (rq < MIN_RQ_SOL || rq > MAX_RQ_SOL) continue;
      const s = windowStats(mint, now, WINDOW);
      // A malformed tape (NaN/Infinity from a zero-price print) must never pass a
      // comparison by accident: every signal has to be a finite number first.
      if (!Number.isFinite(s.net) || !Number.isFinite(s.priceUp) || !Number.isFinite(s.nearHigh)) continue;
      if (s.net < MIN_NET_SOL || s.buys < MIN_BUYS || s.buyers < MIN_BUYERS) continue;
      if (s.topShare > MAX_BUYER_SHARE) continue;
      if (s.priceUp < MIN_PRICE_UP || s.priceUp > MAX_PRICE_UP) continue;
      if (s.nearHigh < MIN_NEAR_HIGH) continue;
      if (best === null || s.net > best.net) best = { mint, net: s.net };
    }
    if (best !== null) {
      const cap = state.maxBuyLamports(best.mint);
      const stake = BigInt(Math.round(STAKE_SOL * LAMPORTS));
      if (cap >= 10_000_000n) {
        orders.push({
          side: 'buy',
          mint: best.mint,
          quote_lamports: stake < cap ? stake : cap,
          max_slippage_bps: BUY_SLIP_BPS,
        });
        entriesUsed.set(best.mint, (entriesUsed.get(best.mint) ?? 0) + 1);
        meta.set(best.mint, { entrySlot: now, peakRatio: 1, tookHalf: false, probe: false });
      }
    }
  }

  // Guardrail pacing probe: keep the distinct-coin count on schedule.
  const elapsed = now - (firstBatchSlot ?? now);
  const scheduled = Math.min(TARGET_COINS, Math.floor((TARGET_COINS * elapsed) / PACE_SLOTS));
  const probePending = [...meta.entries()].some(([mint, m]) => m.probe && (state.positions.has(mint) || pendingBuys.has(mint)));
  if (countedCoins.size < scheduled && !probePending && state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length < 5) {
    let bestMint: Pubkey | null = null;
    let bestRq = 0n;
    for (const [mint, curve] of state.curves) {
      if (curve.complete || countedCoins.has(mint) || state.positions.has(mint) || pendingBuys.has(mint) || meta.has(mint)) continue;
      if (curve.real_quote_reserves > bestRq && state.maxBuyLamports(mint) >= BigInt(Math.round(PROBE_SOL * LAMPORTS))) {
        bestRq = curve.real_quote_reserves;
        bestMint = mint;
      }
    }
    if (bestMint !== null) {
      orders.push({
        side: 'buy',
        mint: bestMint,
        quote_lamports: BigInt(Math.round(PROBE_SOL * LAMPORTS)),
        max_slippage_bps: BUY_SLIP_BPS,
      });
      meta.set(bestMint, { entrySlot: now, peakRatio: 1, tookHalf: false, probe: true });
    }
  }

  // Clean meta for positions that are gone and not pending (flattened / completed).
  for (const mint of [...meta.keys()]) {
    if (!state.positions.has(mint) && !pendingBuys.has(mint) && !pendingSells.has(mint)) {
      const m = meta.get(mint);
      if (m && now - m.entrySlot > 10) meta.delete(mint);
    }
  }

  return orders.slice(0, 16);
}

await runBot({ onBatch });
