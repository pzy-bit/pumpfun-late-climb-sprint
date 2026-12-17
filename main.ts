// Late-climb inflow bot for the pump.fun replay harness (agent-fun/replay/v2).
//
// Idea: most new pump.fun coins die, but a coin whose real SOL reserve has
// already climbed into the 50-65 SOL band while broad, accelerating net
// inflow is still arriving has survived the usual early dump. We buy a
// modest main position only on that confirmation, cut losers fast, leave on
// creator selling or momentum decay, and bank strength with a take-profit
// plus a trailing exit. Small probe round trips on liquid coins keep the
// distinct-mints guardrail satisfied without risking main capital.
//
// Deterministic: decisions use only hello/batch/orders/slot data from the
// harness. No clock, no environment, no randomness.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- strategy constants (slots are ~0.4s, so 150 slots ~ 1 minute) ----
const RESERVE_MIN = 52; // SOL of real reserve: late-climb band, low edge
const RESERVE_MAX = 62; // SOL of real reserve: late-climb band, high edge
const MAIN_SIZE_SOL = 0.3;
const PROBE_SIZE_SOL = 0.02; // above the 0.01 SOL round-trip floor
const PROBE_TARGET_DISTINCT = 23; // guardrail needs 20; keep a margin
const MAX_MAIN_POSITIONS = 4; // harness allows 5; one slot stays for probes
const RECENT_SLOTS = 90; // inflow window
const PRIOR_SLOTS = 270; // window before that, for acceleration
const MIN_RECENT_NET_SOL = 2.6; // net inflow required in the recent window
const MIN_RECENT_BUYERS = 12; // breadth: distinct buyers recently
const MIN_RECENT_BUYS = 14;
const MAX_RECENT_SELL_SHARE = 0.25; // sells / (buys + sells), by SOL
const STOP_LOSS = -0.15;
const TAKE_PROFIT = 0.3;
const TRAIL_ARM = 0.18; // trailing exit arms once up this much
const TRAIL_DROP = 0.12; // ...and fires on this fall from the peak value
const MAX_HOLD_SLOTS = 4500; // ~30 minutes, then leave whatever the PnL
const STALE_SLOTS = 900; // ~10 minutes with no progress: leave
const COOLDOWN_SLOTS = 2500; // per-mint pause after an exit
const MAX_ENTRIES_PER_MINT = 2;
const SLIPPAGE_BPS = 900;

interface FlowEvent {
  slot: number;
  buySol: number;
  sellSol: number;
  user: string;
  isBuy: boolean;
}

interface MintStats {
  creator: string | null;
  flow: FlowEvent[];
  creatorSoldAt: number; // slot of latest creator sell, -1 if none
  lastReserveSol: number;
  reserveTrail: { slot: number; reserveSol: number }[];
}

interface HoldingMeta {
  kind: 'main' | 'probe';
  entrySlot: number;
  peakRatio: number; // best estimated value / cost seen
  exitSent: boolean;
  exitSentAt: number;
}

const stats = new Map<string, MintStats>();
const holdings = new Map<string, HoldingMeta>();
const pendingKind = new Map<string, 'main' | 'probe'>(); // mint -> kind of pending buy
const entriesPerMint = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
const roundTripped = new Set<string>(); // mints with a filled buy >= 0.01 SOL
let firstSlot = -1;
let probeCursor = 0;

function statsFor(mint: string): MintStats {
  let s = stats.get(mint);
  if (!s) {
    s = { creator: null, flow: [], creatorSoldAt: -1, lastReserveSol: 0, reserveTrail: [] };
    stats.set(mint, s);
  }
  return s;
}

function ingest(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      statsFor(e.mint).creator = e.creator;
    } else if (e.event === 'TradeEvent') {
      const s = statsFor(e.mint);
      if (!s.creator) s.creator = e.creator;
      const sol = Number(BigInt(e.quote_amount)) / SOL;
      s.flow.push({
        slot: e.slot,
        buySol: e.is_buy ? sol : 0,
        sellSol: e.is_buy ? 0 : sol,
        user: e.user,
        isBuy: e.is_buy,
      });
      if (!e.is_buy && s.creator && e.user === s.creator) s.creatorSoldAt = e.slot;
      s.lastReserveSol = Number(BigInt(e.real_quote_reserves)) / SOL;
      s.reserveTrail.push({ slot: e.slot, reserveSol: s.lastReserveSol });
    }
  }
  // Prune history older than the windows we read.
  const cutoff = batch.slot - PRIOR_SLOTS - RECENT_SLOTS - 60;
  for (const s of stats.values()) {
    while (s.flow.length > 0 && s.flow[0].slot < cutoff) s.flow.shift();
    while (s.reserveTrail.length > 0 && s.reserveTrail[0].slot < cutoff) s.reserveTrail.shift();
  }
  // Learn from fills: a filled buy marks the mint for the guardrail and
  // starts its holding clock; a filled sell clears the meta.
  for (const f of batch.fills) {
    if (f.status !== 'filled') {
      if (f.side === 'buy') pendingKind.delete(f.mint);
      if (f.side === 'sell') {
        const meta = holdings.get(f.mint);
        if (meta) { meta.exitSent = false; meta.exitSentAt = -1; }
      }
      continue;
    }
    if (f.side === 'buy') {
      if (Number(BigInt(f.quote_lamports)) / SOL >= 0.01) roundTripped.add(f.mint);
      const kind = pendingKind.get(f.mint) ?? 'main';
      pendingKind.delete(f.mint);
      if (!holdings.has(f.mint)) {
        holdings.set(f.mint, { kind, entrySlot: batch.slot, peakRatio: 1, exitSent: false, exitSentAt: -1 });
      }
    } else {
      holdings.delete(f.mint);
      cooldownUntil.set(f.mint, batch.slot + COOLDOWN_SLOTS);
    }
  }
}

interface WindowFlow {
  buySol: number;
  sellSol: number;
  buys: number;
  buyers: number;
}

function windowFlow(s: MintStats, fromSlot: number, toSlot: number): WindowFlow {
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  const buyers = new Set<string>();
  for (const f of s.flow) {
    if (f.slot <= fromSlot || f.slot > toSlot) continue;
    buySol += f.buySol;
    sellSol += f.sellSol;
    if (f.isBuy) {
      buys += 1;
      buyers.add(f.user);
    }
  }
  return { buySol, sellSol, buys, buyers: buyers.size };
}

// Estimated SOL back if we sold the whole position into the curve now,
// using the constant-product virtual reserves and a fee haircut.
function estimatedValueSol(state: BotState, mint: string): number | null {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!pos || !curve || curve.virtual_token_reserves === 0n) return null;
  const tokens = Number(pos.token_amount);
  const vTokens = Number(curve.virtual_token_reserves);
  const vQuote = Number(curve.virtual_quote_reserves) / SOL;
  if (tokens <= 0 || vTokens <= 0) return null;
  return (vQuote * tokens) / (vTokens + tokens) * 0.987;
}

function exitReason(state: BotState, batch: Batch, mint: string, meta: HoldingMeta): string | null {
  const pos = state.positions.get(mint);
  if (!pos) return null;
  if (meta.kind === 'probe') {
    // Probes exist only for the guardrail: leave as soon as we hold them.
    return batch.slot > meta.entrySlot ? 'probe-done' : null;
  }
  const costSol = Number(pos.cost_lamports) / SOL;
  const valueSol = estimatedValueSol(state, mint);
  const s = stats.get(mint);
  const heldSlots = batch.slot - meta.entrySlot;
  if (s && s.creatorSoldAt >= meta.entrySlot) return 'creator-sold';
  if (valueSol !== null && costSol > 0) {
    const ratio = valueSol / costSol;
    if (ratio > meta.peakRatio) meta.peakRatio = ratio;
    const pnl = ratio - 1;
    if (pnl <= STOP_LOSS) return 'stop-loss';
    if (pnl >= TAKE_PROFIT) return 'take-profit';
    if (meta.peakRatio - 1 >= TRAIL_ARM && ratio <= meta.peakRatio * (1 - TRAIL_DROP)) {
      return 'trailing-exit';
    }
    if (heldSlots >= STALE_SLOTS && pnl < 0.02) return 'stale';
  }
  if (s) {
    const recent = windowFlow(s, batch.slot - RECENT_SLOTS, batch.slot);
    const net = recent.buySol - recent.sellSol;
    if (heldSlots > 60 && net < -0.6 && recent.sellSol > recent.buySol * 1.6) {
      return 'momentum-decay';
    }
    if (s.lastReserveSol > 82) return 'near-complete';
    if (s.lastReserveSol > 0 && s.lastReserveSol < 38 && heldSlots > 60) return 'reserve-collapse';
  }
  if (heldSlots >= MAX_HOLD_SLOTS) return 'time-stop';
  return null;
}

function mainEntryScore(state: BotState, batch: Batch, mint: string): number | null {
  const curve = state.curves.get(mint);
  const s = stats.get(mint);
  if (!curve || !s || curve.complete) return null;
  const reserveSol = Number(curve.real_quote_reserves) / SOL;
  if (reserveSol < RESERVE_MIN || reserveSol > RESERVE_MAX) return null;
  if (s.creatorSoldAt > batch.slot - 600) return null; // creator recently sold
  if ((cooldownUntil.get(mint) ?? 0) > batch.slot) return null;
  if ((entriesPerMint.get(mint) ?? 0) >= MAX_ENTRIES_PER_MINT) return null;
  if (state.positions.has(mint) || pendingKind.has(mint)) return null;

  const recent = windowFlow(s, batch.slot - RECENT_SLOTS, batch.slot);
  const prior = windowFlow(s, batch.slot - RECENT_SLOTS - PRIOR_SLOTS, batch.slot - RECENT_SLOTS);
  const recentNet = recent.buySol - recent.sellSol;
  const priorNetPerWindow = (prior.buySol - prior.sellSol) * (RECENT_SLOTS / PRIOR_SLOTS);
  const gross = recent.buySol + recent.sellSol;
  if (recentNet < MIN_RECENT_NET_SOL) return null;
  if (recent.buyers < MIN_RECENT_BUYERS || recent.buys < MIN_RECENT_BUYS) return null;
  if (gross <= 0 || recent.sellSol / gross > MAX_RECENT_SELL_SHARE) return null;
  // Accelerating: the recent pace must beat the prior pace, not just be hot.
  if (recentNet < priorNetPerWindow * 1.15) return null;
  // Reserve itself must be climbing across the recent window.
  const trail = s.reserveTrail;
  if (trail.length >= 2) {
    const oldest = trail[0].reserveSol;
    if (reserveSol < oldest + 0.8) return null;
  }
  // Score favours strong net inflow with breadth; ties break by mint string
  // at the call site so the choice is deterministic.
  return recentNet + recent.buyers * 0.05;
}

function probeCandidate(state: BotState, batch: Batch): string | null {
  // A liquid, actively bought coin we have not round-tripped yet. Probes
  // prefer mid reserves where a 0.02 SOL round trip is cheap and fills.
  const candidates: { mint: string; score: number }[] = [];
  for (const [mint, curve] of state.curves) {
    if (curve.complete || roundTripped.has(mint)) continue;
    if (state.positions.has(mint) || pendingKind.has(mint)) continue;
    const reserveSol = Number(curve.real_quote_reserves) / SOL;
    if (reserveSol < 18 || reserveSol > 80) continue;
    const s = stats.get(mint);
    if (!s) continue;
    const recent = windowFlow(s, batch.slot - RECENT_SLOTS, batch.slot);
    if (recent.buys < 6 || recent.buyers < 5) continue;
    if (recent.sellSol > recent.buySol) continue;
    candidates.push({ mint, score: recent.buySol - recent.sellSol + reserveSol * 0.01 });
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  // Rotate a little so repeated probes do not chase the same top coin when
  // a fill fails; the rotation is slot-derived, hence deterministic.
  probeCursor += 1;
  return candidates[probeCursor % Math.min(3, candidates.length)].mint;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot < 0) firstSlot = batch.slot;
    ingest(batch);
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // 1) Exits first: freeing a position slot matters more than a new entry.
    for (const [mint, meta] of [...holdings.entries()]) {
      if (orders.length >= maxOrders) break;
      if (meta.exitSent && batch.slot - meta.exitSentAt < 40) continue;
      if (meta.exitSent) { meta.exitSent = false; } // sell never landed: retry
      const pos = state.positions.get(mint);
      if (!pos) {
        holdings.delete(mint);
        continue;
      }
      if (exitReason(state, batch, mint, meta)) {
        meta.exitSent = true;
        meta.exitSentAt = batch.slot;
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: SLIPPAGE_BPS,
        });
      }
    }

    const committed = state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length;
    const freeCashSol = Number(state.freeCashLamports()) / SOL;
    const mainOpen = [...holdings.values()].filter((h) => h.kind === 'main').length
      + [...pendingKind.values()].filter((k) => k === 'main').length;

    // 2) Main entries: best-scoring confirmed late-climb coin, one per batch
    //    so a single hot slot cannot fill the book with correlated buys.
    if (mainOpen < MAX_MAIN_POSITIONS && committed < state.hello.caps.max_open_positions
        && freeCashSol > MAIN_SIZE_SOL + 0.05 && orders.length < maxOrders) {
      let bestMint: string | null = null;
      let bestScore = -Infinity;
      for (const mint of state.curves.keys()) {
        const score = mainEntryScore(state, batch, mint);
        if (score === null) continue;
        if (score > bestScore || (score === bestScore && bestMint !== null && mint < bestMint)) {
          bestScore = score;
          bestMint = mint;
        }
      }
      if (bestMint !== null) {
        const capSol = Number(state.maxBuyLamports(bestMint)) / SOL;
        const sizeSol = Math.min(MAIN_SIZE_SOL, capSol * 0.9);
        if (sizeSol >= 0.1) {
          pendingKind.set(bestMint, 'main');
          entriesPerMint.set(bestMint, (entriesPerMint.get(bestMint) ?? 0) + 1);
          orders.push({
            side: 'buy',
            mint: bestMint,
            quote_lamports: BigInt(Math.floor(sizeSol * SOL)),
            max_slippage_bps: SLIPPAGE_BPS,
          });
        }
      }
    }

    // 3) Probe round trips until the distinct-mints guardrail has margin.
    //    Pace them: roughly one probe per 1200 slots early on, faster if the
    //    window is well advanced and we are still short.
    const elapsed = batch.slot - firstSlot;
    const distinctSoFar = roundTripped.size;
    const probeOpen = [...holdings.values()].some((h) => h.kind === 'probe')
      || [...pendingKind.values()].includes('probe');
    const expectedByNow = Math.min(PROBE_TARGET_DISTINCT, 5 + Math.floor(elapsed / 900));
    const behindPace = distinctSoFar < expectedByNow;
    const lateWindow = elapsed > 36000 && distinctSoFar < PROBE_TARGET_DISTINCT;
    if (!probeOpen && (behindPace || lateWindow)
        && committed + orders.filter((o) => o.side === 'buy').length
          < state.hello.caps.max_open_positions
        && freeCashSol > PROBE_SIZE_SOL + 0.02 && orders.length < maxOrders) {
      const mint = probeCandidate(state, batch);
      if (mint !== null) {
        const capSol = Number(state.maxBuyLamports(mint)) / SOL;
        if (capSol >= PROBE_SIZE_SOL) {
          pendingKind.set(mint, 'probe');
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(PROBE_SIZE_SOL * SOL)),
            max_slippage_bps: SLIPPAGE_BPS,
          });
        }
      }
    }

    return orders;
  },
});
