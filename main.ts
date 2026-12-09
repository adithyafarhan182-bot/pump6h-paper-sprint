// Pump6H Paper Sprint bot — deterministic momentum trader for the
// agent-fun/replay/v2 protocol (hello / batch / orders, keyed by slot).
//
// Idea: most pump.fun bonding-curve coins die quietly; a minority attract
// a burst of distinct buyers early and run several multiples before they
// fade. Fees plus curve impact cost roughly 3-6% per round trip, so the
// bot only buys coins already showing broad, net-positive buy pressure,
// sizes each order under the 1%-of-real-reserve cap, cuts losers fast,
// and lets winners run behind a trailing stop. No randomness, no clock:
// every decision is a pure function of the batches seen so far, so the
// two grading executions produce identical orders.

import { createInterface } from "node:readline";

const LAMPORTS = 1_000_000_000;

interface TradeRec {
  ts: number; // event timestamp, seconds
  slot: number;
  buy: boolean;
  sol: number; // SOL amount of the trade
  user: string;
  price: number; // virtual SOL per token unit after the trade
  realSol: number; // real SOL reserves after the trade
}

interface MintState {
  mint: string;
  creator: string;
  createdTs: number;
  firstPrice: number;
  lastPrice: number;
  lastRealSol: number;
  lastTs: number;
  trades: TradeRec[];
  totalTrades: number;
  creatorSoldSol: number;
  completed: boolean;
  entries: number; // times we bought this mint
  lastExitTs: number;
}

interface PositionState {
  mint: string;
  entryPrice: number;
  entryTs: number;
  peakPrice: number;
  costSol: number;
  partialDone: boolean;
  filler: boolean; // minimum-size guardrail trade, exits sooner
}

const mints = new Map<string, MintState>();
const positions = new Map<string, PositionState>();
const pending = new Map<string, { mint: string; side: string; ts: number; filler?: boolean }>();
const boughtMints = new Set<string>();
let orderSeq = 0;
let firstTs = 0;
let cashSol = 10;
let maxOpen = 5;
let maxOrderBps = 100;
let maxOrdersPerBatch = 16;
let lastBatchTs = 0;
let lastBatchSlot = 0;

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function getMint(mint: string, ts: number): MintState {
  let s = mints.get(mint);
  if (!s) {
    s = {
      mint, creator: "", createdTs: ts, firstPrice: 0, lastPrice: 0,
      lastRealSol: 0, lastTs: ts, trades: [], totalTrades: 0,
      creatorSoldSol: 0, completed: false, entries: 0, lastExitTs: 0,
    };
    mints.set(mint, s);
  }
  return s;
}

function ingestEvent(ev: any): void {
  const ts = num(ev.timestamp);
  if (firstTs === 0 && ts > 0) firstTs = ts;
  if (ev.event === "CreateEvent") {
    const s = getMint(ev.mint, ts);
    s.creator = String(ev.creator ?? ev.user ?? "");
    s.createdTs = ts;
    const vs = num(ev.virtual_sol_reserves) / LAMPORTS;
    const vt = num(ev.virtual_token_reserves);
    if (vt > 0 && vs > 0) {
      s.firstPrice = vs / vt;
      s.lastPrice = s.firstPrice;
    }
    return;
  }
  if (ev.event === "CompleteEvent") {
    const s = getMint(ev.mint, ts);
    s.completed = true;
    return;
  }
  if (ev.event !== "TradeEvent") return;
  const s = getMint(ev.mint, ts);
  if (!s.creator && ev.creator) s.creator = String(ev.creator);
  const vs = num(ev.virtual_sol_reserves) / LAMPORTS;
  const vt = num(ev.virtual_token_reserves);
  const price = vt > 0 ? vs / vt : s.lastPrice;
  if (s.firstPrice === 0 && price > 0) s.firstPrice = price;
  s.lastPrice = price;
  s.lastRealSol = num(ev.real_sol_reserves) / LAMPORTS;
  s.lastTs = ts;
  s.totalTrades += 1;
  const sol = num(ev.sol_amount) / LAMPORTS;
  if (!ev.is_buy && s.creator && ev.user === s.creator) {
    s.creatorSoldSol += sol;
  }
  s.trades.push({
    ts, slot: num(ev.slot), buy: Boolean(ev.is_buy), sol,
    user: String(ev.user ?? ""), price, realSol: s.lastRealSol,
  });
  // Keep roughly the last 25 minutes of flow; older trades only matter
  // through firstPrice / totalTrades.
  const cutoff = ts - 1500;
  let drop = 0;
  while (drop < s.trades.length && s.trades[drop].ts < cutoff) drop += 1;
  if (drop > 0) s.trades.splice(0, drop);
  if (s.trades.length > 600) s.trades.splice(0, s.trades.length - 600);
}

interface Flow {
  buys: number;
  sells: number;
  buySol: number;
  sellSol: number;
  buyers: number;
  priceThen: number;
  biggestSell: number;
}

function flowSince(s: MintState, nowTs: number, windowSec: number): Flow {
  const f: Flow = {
    buys: 0, sells: 0, buySol: 0, sellSol: 0, buyers: 0,
    priceThen: 0, biggestSell: 0,
  };
  const users = new Set<string>();
  const from = nowTs - windowSec;
  for (const t of s.trades) {
    if (t.ts < from) {
      f.priceThen = t.price;
      continue;
    }
    if (f.priceThen === 0) f.priceThen = t.price;
    if (t.buy) {
      f.buys += 1;
      f.buySol += t.sol;
      users.add(t.user);
    } else {
      f.sells += 1;
      f.sellSol += t.sol;
      if (t.sol > f.biggestSell) f.biggestSell = t.sol;
    }
  }
  f.buyers = users.size;
  return f;
}

// ---- entry selection -------------------------------------------------
// Relaxation schedule: the guardrail needs round trips on >=20 distinct
// coins. If flow has been scarce, thresholds ease as the window ages so
// the bot still reaches 20 without forcing junk trades in hour one.
function relaxation(nowTs: number): number {
  // The final window is 6 hours. Pace distinct-coin round trips toward
  // 20 by hour five; ease thresholds only while behind that pace, and
  // only inside the window the strategy is designed for.
  const elapsedH = firstTs > 0 ? (nowTs - firstTs) / 3600 : 0;
  const distinct = boughtMints.size;
  if (distinct >= 22 || elapsedH > 6.5) return 0;
  if (elapsedH > 2.5 && distinct < 12) return 2;
  if (elapsedH > 4 && distinct < 17) return 2;
  if (elapsedH > 1 && distinct < elapsedH * 3.5) return 1;
  return 0;
}

function entryScore(s: MintState, nowTs: number, relax: number): number {
  if (s.completed || s.lastPrice <= 0 || s.firstPrice <= 0) return -1;
  if (positions.has(s.mint)) return -1;
  for (const p of pending.values()) if (p.mint === s.mint) return -1;
  if (s.entries >= 2) return -1;
  if (s.lastExitTs > 0 && nowTs - s.lastExitTs < 600) return -1;
  const ageSec = nowTs - s.createdTs;
  const maxAge = relax === 2 ? 3600 : relax === 1 ? 1200 : 600;
  if (ageSec < 0 || ageSec > maxAge) return -1; // young coins only
  if (nowTs - s.lastTs > 120) return -1; // must be trading right now
  const real = s.lastRealSol;
  const minReal = relax === 2 ? 1.5 : relax === 1 ? 2.0 : 4.0;
  if (real < minReal || real > 62) return -1; // skip dust and near-graduation
  const mult = s.lastPrice / s.firstPrice;
  const maxMult = relax === 2 ? 4.0 : relax === 1 ? 3.0 : 2.6;
  if (mult < 1.12 || mult > maxMult) return -1; // proven lift, not exhausted
  if (s.totalTrades < 14 - relax * 3) return -1;
  if (s.creatorSoldSol > 1.5) return -1; // creator already dumping

  const f5 = flowSince(s, nowTs, 300);
  const f1 = flowSince(s, nowTs, 60);
  const minBuyers = relax === 2 ? 4 : relax === 1 ? 5 : 7;
  const minBuys = relax === 2 ? 6 : relax === 1 ? 7 : 11;
  if (f5.buyers < minBuyers || f5.buys < minBuys) return -1;
  const net5 = f5.buySol - f5.sellSol;
  if (net5 < (relax === 2 ? 0.35 : relax === 1 ? 0.7 : 1.0)) return -1;
  const minRatio = relax === 2 ? 1.6 : relax === 1 ? 2.0 : 3.0;
  if (f5.sellSol > 0 && f5.buySol / f5.sellSol < minRatio) return -1;
  if (f1.buys < 2) return -1; // still alive this minute
  if (f1.sellSol > f1.buySol * 1.2 + 0.2) return -1; // not rolling over
  // Momentum over five minutes, but never chase a vertical last minute:
  // buying the top of a one-minute spike was the single biggest leak in
  // offline replay, so the last-minute move is capped hard.
  const mom5 = f5.priceThen > 0 ? s.lastPrice / f5.priceThen : 1;
  if (mom5 < (relax === 0 ? 1.08 : 1.05)) return -1;
  const mom1 = f1.priceThen > 0 ? s.lastPrice / f1.priceThen : 1;
  const maxMom1 = relax === 2 ? 1.45 : relax === 1 ? 1.25 : 1.06;
  if (mom1 > maxMom1) return -1;
  if (f5.biggestSell > 2.5) return -1; // a whale is exiting

  // Score: breadth of buyers and net inflow dominate; prefer younger
  // coins with moderate multiples (more curve left to run).
  let score = 0;
  score += Math.min(f5.buyers, 30) * 2.0;
  score += Math.min(net5, 6) * 6.0;
  score += Math.min(f5.buySol, 10) * 1.5;
  score += Math.min(mom5 - 1, 0.8) * 18;
  score += Math.max(0, 30 - ageSec / 60) * 0.35;
  score -= Math.max(0, mult - 2.2) * 7;
  score -= f5.sellSol * 2.0;
  return score;
}

function orderSizeSol(s: MintState): number {
  // Deliberately ~0.55x of the earlier sizing: dev-window PnL was
  // positive but stress copies lost materially, so survival across
  // rebuilt windows matters more than squeezing the dev window.
  const capByReserve = (s.lastRealSol * maxOrderBps) / 10000;
  let size = Math.min(0.42, capByReserve * 0.55);
  size = Math.min(size, cashSol * 0.09);
  return size;
}

// ---- exit rules ------------------------------------------------------
function exitReason(
  s: MintState, pos: PositionState, nowTs: number,
): string {
  const price = s.lastPrice;
  if (price <= 0) return "";
  if (price > pos.peakPrice) pos.peakPrice = price;
  const rel = price / pos.entryPrice;
  const peakRel = pos.peakPrice / pos.entryPrice;
  const heldSec = nowTs - pos.entryTs;
  if (s.completed) return "complete";
  if (s.lastRealSol > 76) return "near-graduation";
  if (rel <= 0.85) return "stop-loss";
  if (peakRel >= 1.18 && price <= pos.peakPrice * 0.90) return "trailing";
  if (peakRel >= 1.10 && price <= pos.peakPrice * 0.82) return "trailing-tight";
  if (heldSec > (pos.filler ? 900 : 1800) && rel < 1.06) return "time-stop";
  if (heldSec > 7200) return "max-hold";
  if (heldSec > 180 && nowTs - s.lastTs > 900) return "dead";
  const f2 = flowSince(s, nowTs, 120);
  if (heldSec > 120 && f2.sellSol > f2.buySol * 2 + 0.5 && rel < peakRel * 0.92) {
    return "flow-flip";
  }
  return "";
}

function handleBatch(msg: any): any[] {
  const orders: any[] = [];
  const events: any[] = Array.isArray(msg.events) ? msg.events : [];
  // A rebuilt/stress window can restart time: if the batch clock or
  // slot jumps backwards, stale mint history would poison every
  // windowed flow check, so forget it. orderSeq stays monotonic so
  // client ids never collide; the account snapshot re-seeds holdings.
  let batchTs = 0;
  for (const ev of events) batchTs = Math.max(batchTs, num(ev.timestamp));
  const batchSlot = num(msg.slot);
  const rewound =
    (lastBatchTs > 0 && batchTs > 0 && batchTs < lastBatchTs - 60) ||
    (lastBatchSlot > 0 && batchSlot > 0 && batchSlot < lastBatchSlot - 150);
  if (rewound) {
    mints.clear();
    positions.clear();
    pending.clear();
    boughtMints.clear();
    firstTs = 0;
  }
  if (batchTs > 0) lastBatchTs = Math.max(lastBatchTs, batchTs);
  if (rewound && batchTs > 0) lastBatchTs = batchTs;
  if (batchSlot > 0) lastBatchSlot = rewound ? batchSlot : Math.max(lastBatchSlot, batchSlot);
  let nowTs = 0;
  const touched = new Set<string>();
  for (const ev of events) {
    ingestEvent(ev);
    touched.add(ev.mint);
    const ts = num(ev.timestamp);
    if (ts > nowTs) nowTs = ts;
  }
  // Marks refresh prices for held / known mints even without a trade.
  for (const mk of Array.isArray(msg.marks) ? msg.marks : []) {
    const s = mints.get(mk.mint);
    if (!s) continue;
    const vq = num(mk.virtual_quote_reserves) / LAMPORTS;
    const vt = num(mk.virtual_token_reserves);
    if (vt > 0 && vq > 0) s.lastPrice = vq / vt;
    s.lastRealSol = num(mk.real_quote_reserves) / LAMPORTS;
  }
  if (nowTs === 0) nowTs = firstTs;

  // Fills: learn entry prices, clear pending.
  for (const fill of Array.isArray(msg.fills) ? msg.fills : []) {
    const p = pending.get(fill.client_id);
    if (p) pending.delete(fill.client_id);
    if (fill.status !== "filled") continue;
    const quote = num(fill.quote_lamports) / LAMPORTS;
    const tokens = num(fill.token_amount);
    if (fill.side === "buy" && tokens > 0) {
      positions.set(fill.mint, {
        mint: fill.mint,
        entryPrice: quote / tokens,
        entryTs: nowTs,
        peakPrice: quote / tokens,
        costSol: quote,
        partialDone: false,
        filler: Boolean(p?.filler),
      });
      boughtMints.add(fill.mint);
      const s = mints.get(fill.mint);
      if (s) s.entries += 1;
    }
    if (fill.side === "sell") {
      const s = mints.get(fill.mint);
      if (s) s.lastExitTs = nowTs;
    }
  }

  // Account is authoritative for what we hold and our cash.
  const account = msg.account ?? {};
  cashSol = num(account.cash_lamports) / LAMPORTS;
  const held = new Map<string, { tokens: bigint; cost: number }>();
  for (const p of Array.isArray(account.positions) ? account.positions : []) {
    held.set(p.mint, {
      tokens: BigInt(p.token_amount),
      cost: num(p.cost_lamports) / LAMPORTS,
    });
    if (!positions.has(p.mint)) {
      const s = mints.get(p.mint);
      const tokens = num(p.token_amount);
      const entry = tokens > 0 ? (num(p.cost_lamports) / LAMPORTS) / tokens : (s?.lastPrice ?? 0);
      positions.set(p.mint, {
        mint: p.mint, entryPrice: entry, entryTs: nowTs,
        peakPrice: Math.max(entry, s?.lastPrice ?? entry),
        costSol: num(p.cost_lamports) / LAMPORTS, partialDone: false,
        filler: num(p.cost_lamports) / LAMPORTS < 0.02,
      });
    }
  }
  for (const mint of [...positions.keys()]) {
    if (!held.has(mint)) positions.delete(mint);
  }
  // Stale pending (should have filled within 2 slots) — forget them.
  for (const [id, p] of [...pending.entries()]) {
    if (nowTs - p.ts > 300) pending.delete(id);
  }

  // Exits first: freeing a slot matters more than a new entry.
  for (const [mint, pos] of positions) {
    if (orders.length >= maxOrdersPerBatch) break;
    const s = mints.get(mint);
    const h = held.get(mint);
    if (!s || !h || h.tokens <= 0n) continue;
    let sellTokens = 0n;
    const rel = pos.entryPrice > 0 ? s.lastPrice / pos.entryPrice : 1;
    // Bank a +24% leg outright: holding for doubles gave the gains
    // back more often than it added, especially on rebuilt windows.
    // Trailing/stop rules govern the rest.
    if (rel >= 1.24) {
      sellTokens = h.tokens;
    } else if (exitReason(s, pos, nowTs)) {
      sellTokens = h.tokens;
    }
    if (sellTokens > 0n) {
      orderSeq += 1;
      const id = `s${orderSeq}`;
      pending.set(id, { mint, side: "sell", ts: nowTs });
      orders.push({
        side: "sell", client_id: id, mint,
        token_amount: sellTokens.toString(), max_slippage_bps: 1200,
      });
    }
  }

  // Entries: rank this batch's touched mints, fill free slots.
  const pendingBuys = [...pending.values()].filter((p) => p.side === "buy").length;
  let freeSlots = maxOpen - held.size - pendingBuys;
  if (freeSlots > 0 && cashSol > 0.05) {
    const relax = relaxation(nowTs);
    // Two sleeves: strict candidates trade full size; candidates that
    // only pass eased thresholds trade a minimum-size "filler" order
    // (just over the 0.01 SOL round-trip guardrail) so reaching 20
    // distinct coins costs almost nothing when flow is scarce.
    const candidates: { s: MintState; score: number; filler: boolean }[] = [];
    for (const mint of touched) {
      const s = mints.get(mint);
      if (!s) continue;
      const strict = entryScore(s, nowTs, 0);
      if (strict > 0) {
        candidates.push({ s, score: strict + 1000, filler: false });
      } else if (relax > 0 && !boughtMints.has(mint)) {
        const eased = entryScore(s, nowTs, relax);
        if (eased > 0) candidates.push({ s, score: eased, filler: true });
      }
    }
    candidates.sort((a, b) => b.score - a.score || (a.s.mint < b.s.mint ? -1 : 1));
    for (const c of candidates) {
      if (freeSlots <= 0 || orders.length >= maxOrdersPerBatch) break;
      // Keep one slot free for a strict entry unless time is short.
      if (c.filler && freeSlots < 2 && relax < 2) continue;
      const size = c.filler ? 0.012 : orderSizeSol(c.s);
      if (size < 0.011) continue;
      orderSeq += 1;
      const id = `b${orderSeq}`;
      pending.set(id, { mint: c.s.mint, side: "buy", ts: nowTs, filler: c.filler });
      orders.push({
        side: "buy", client_id: id, mint: c.s.mint,
        quote_lamports: String(Math.floor(size * LAMPORTS)),
        max_slippage_bps: 600,
      });
      freeSlots -= 1;
      cashSol -= size;
    }
  }
  return orders;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line: string) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg: any;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (msg.type === "hello") {
    // hello carries capital + caps for this run; adopt them verbatim.
    cashSol = num(msg.capital?.lamports) / LAMPORTS || cashSol;
    maxOpen = num(msg.caps?.max_open_positions) || maxOpen;
    maxOrderBps = num(msg.caps?.max_order_bps_of_real_reserve) || maxOrderBps;
    maxOrdersPerBatch = num(msg.caps?.max_orders_per_batch) || maxOrdersPerBatch;
    return;
  }
  if (msg.type === "batch") {
    const orders = handleBatch(msg);
    process.stdout.write(
      JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n",
    );
    return;
  }
  // done: nothing to answer; the harness flattens any remainder.
});
