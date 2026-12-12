// Dip-bounce scaler for the Pump.fun 6h paper sprint (make.fun).
// Enter a coin that fell 30-50% from its trailing peak and is bouncing,
// then keep adding toward a fixed SOL target while the position is not
// deeply underwater. All exit and add decisions use the constant-product
// liquidation value of the held tokens, never the mark price.
import { runBot } from "./vendor/makefun-bot.ts";
import type { Batch, BotState, OrderInput } from "./vendor/makefun-bot.ts";

const LAMPORTS = 1_000_000_000;
const PEAK_WINDOW_SLOTS = 1500;
const DIP_LOW_RATIO = 0.5;
const DIP_HIGH_RATIO = 0.7;
const BOUNCE_RATIO = 1.08;
const MIN_REAL_SOL = 10;
const ENTRY_STAKE_SOL = 0.5;
// Filled cost each open position is scaled toward, adds included.
const TARGET_COST_SOL = 3.0;
const MIN_BUY_SOL = 0.008;
const CAP_FRACTION = 0.97;
const RESERVE_SOL = 0.02;
const ENTRY_SLIPPAGE_BPS = 500;
const ADD_SLIPPAGE_BPS = 10000;
const SELL_SLIPPAGE_BPS = 3000;
const TAKE_PROFIT_GAIN = 0.4;
const STOP_LOSS_GAIN = -0.12;
const TRAIL_ARM_GAIN = 0.1;
const TRAIL_DROP = 0.12;
const ADD_MIN_GAIN = -0.1;
const MAX_HOLD_SLOTS = 1200;
const REENTRY_COOLDOWN_SLOTS = 150;
const LIQUIDATION_FEE_KEEP = 1 - 125 / 10000;

interface PricePoint {
  slot: number;
  price: number;
}

interface FlowPoint {
  buy: boolean;
  sol: number;
}

interface PositionMeta {
  openedSlot: number;
  bestGain: number;
}

const priceHistory = new Map<string, PricePoint[]>();
const flowHistory = new Map<string, FlowPoint[]>();
const positionMeta = new Map<string, PositionMeta>();
const cooldownUntil = new Map<string, number>();

function recordTrade(mint: string, slot: number, price: number, buy: boolean, sol: number): void {
  let points = priceHistory.get(mint);
  if (points === undefined) {
    points = [];
    priceHistory.set(mint, points);
  }
  points.push({ slot, price });
  const cutoff = slot - PEAK_WINDOW_SLOTS;
  let drop = 0;
  while (drop < points.length && points[drop].slot < cutoff) drop += 1;
  if (drop > 0) points.splice(0, drop);
  let flow = flowHistory.get(mint);
  if (flow === undefined) {
    flow = [];
    flowHistory.set(mint, flow);
  }
  flow.push({ buy, sol });
  if (flow.length > 6) flow.shift();
}

function dipBounceSignal(mint: string): boolean {
  const points = priceHistory.get(mint);
  if (points === undefined || points.length < 3) return false;
  let peakIndex = 0;
  for (let i = 1; i < points.length; i += 1) {
    if (points[i].price > points[peakIndex].price) peakIndex = i;
  }
  if (peakIndex >= points.length - 1) return false;
  const peak = points[peakIndex].price;
  if (!(peak > 0)) return false;
  let low = Infinity;
  for (let i = peakIndex + 1; i < points.length; i += 1) {
    if (points[i].price < low) low = points[i].price;
  }
  const current = points[points.length - 1].price;
  const lowRatio = low / peak;
  const currentRatio = current / peak;
  if (lowRatio < DIP_LOW_RATIO || lowRatio > DIP_HIGH_RATIO) return false;
  if (currentRatio < DIP_LOW_RATIO || currentRatio > DIP_HIGH_RATIO) return false;
  if (current < low * BOUNCE_RATIO) return false;
  const flow = flowHistory.get(mint);
  if (flow === undefined || flow.length === 0) return false;
  let buys = 0;
  let netSol = 0;
  for (const point of flow) {
    if (point.buy) {
      buys += 1;
      netSol += point.sol;
    } else {
      netSol -= point.sol;
    }
  }
  if (buys < 3) return false;
  if (netSol < 0) return false;
  if (!flow[flow.length - 1].buy) return false;
  return true;
}

function liquidationGain(state: BotState, batch: Batch, mint: string): number | null {
  const holding = state.positions.get(mint);
  if (holding === undefined) return null;
  // Marks carry this bot's own curve impact; event reserves do not, and
  // would understate the liquidation value of a large position.
  const mark = batch.marks.find((candidate) => candidate.mint === mint);
  const curve = state.curves.get(mint);
  const reserves = mark ?? curve;
  if (reserves === undefined) return null;
  const tokens = Number(holding.token_amount);
  const cost = Number(holding.cost_lamports);
  if (!(tokens > 0) || !(cost > 0)) return null;
  const virtualQuote = Number(reserves.virtual_quote_reserves);
  const virtualToken = Number(reserves.virtual_token_reserves);
  const realQuote = Number(reserves.real_quote_reserves);
  if (!(virtualToken > 0) || !(virtualQuote > 0)) return null;
  let quoteOut = (tokens * virtualQuote) / (virtualToken + tokens);
  if (quoteOut > realQuote) quoteOut = realQuote;
  const liquidation = quoteOut * LIQUIDATION_FEE_KEEP;
  return liquidation / cost - 1;
}

function pendingBuySol(state: BotState, mint: string): number {
  let total = 0;
  for (const pending of state.pending.values()) {
    if (pending.order.side === "buy" && pending.order.mint === mint) {
      total += Number(pending.order.quote_lamports) / LAMPORTS;
    }
  }
  return total;
}

function hasPendingSide(state: BotState, mint: string, side: "buy" | "sell"): boolean {
  for (const pending of state.pending.values()) {
    if (pending.order.mint === mint && pending.order.side === side) return true;
  }
  return false;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const tradedMints: string[] = [];
  const seenTraded = new Set<string>();
  for (const event of batch.events) {
    if (event.event !== "TradeEvent") continue;
    const virtualToken = Number(event.virtual_token_reserves);
    const virtualQuote = Number(event.virtual_quote_reserves);
    if (virtualToken > 0 && virtualQuote > 0) {
      recordTrade(
        event.mint,
        event.slot,
        virtualQuote / virtualToken,
        event.is_buy,
        Number(event.sol_amount) / LAMPORTS,
      );
    }
    if (!seenTraded.has(event.mint)) {
      seenTraded.add(event.mint);
      tradedMints.push(event.mint);
    }
  }
  for (const fill of batch.fills) {
    if (fill.side === "buy" && fill.status === "filled" && !positionMeta.has(fill.mint)) {
      positionMeta.set(fill.mint, { openedSlot: fill.slot, bestGain: -Infinity });
    }
    if (fill.side === "sell" && fill.status === "filled" && !state.positions.has(fill.mint)) {
      positionMeta.delete(fill.mint);
      cooldownUntil.set(fill.mint, fill.slot + REENTRY_COOLDOWN_SLOTS);
    }
  }
  for (const mint of state.positions.keys()) {
    if (!positionMeta.has(mint)) {
      positionMeta.set(mint, { openedSlot: batch.slot, bestGain: -Infinity });
    }
  }

  const orders: OrderInput[] = [];
  const txFeeSol = Number(state.txFeeLamports()) / LAMPORTS;
  let buyBudgetSol = Number(state.freeCashLamports()) / LAMPORTS - RESERVE_SOL;
  const maxOrders = state.hello.caps.max_orders_per_batch;
  const exiting = new Set<string>();

  for (const [mint, holding] of state.positions) {
    if (orders.length >= maxOrders) break;
    if (hasPendingSide(state, mint, "sell")) {
      exiting.add(mint);
      continue;
    }
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const gain = liquidationGain(state, batch, mint);
    if (gain === null) continue;
    const meta = positionMeta.get(mint);
    if (meta !== undefined && gain > meta.bestGain) meta.bestGain = gain;
    const heldSlots = meta === undefined ? 0 : batch.slot - meta.openedSlot;
    const trailingExit =
      meta !== undefined && meta.bestGain >= TRAIL_ARM_GAIN && gain <= meta.bestGain - TRAIL_DROP;
    if (gain >= TAKE_PROFIT_GAIN || gain <= STOP_LOSS_GAIN || trailingExit || heldSlots >= MAX_HOLD_SLOTS) {
      orders.push({
        side: "sell",
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      exiting.add(mint);
      buyBudgetSol -= txFeeSol;
    }
  }

  for (const mint of state.positions.keys()) {
    if (orders.length >= maxOrders) break;
    if (exiting.has(mint) || hasPendingSide(state, mint, "sell")) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const holding = state.positions.get(mint);
    if (holding === undefined) continue;
    const filledCostSol = Number(holding.cost_lamports) / LAMPORTS;
    const committedCostSol = filledCostSol + pendingBuySol(state, mint);
    if (committedCostSol >= TARGET_COST_SOL) continue;
    const gain = liquidationGain(state, batch, mint);
    if (gain === null || gain < ADD_MIN_GAIN) continue;
    const capSol = (Number(state.maxBuyLamports(mint)) / LAMPORTS) * CAP_FRACTION;
    let amountSol = Math.min(capSol, TARGET_COST_SOL - committedCostSol, buyBudgetSol - txFeeSol);
    if (amountSol < MIN_BUY_SOL) continue;
    amountSol = Math.floor(amountSol * LAMPORTS) / LAMPORTS;
    if (amountSol < MIN_BUY_SOL) continue;
    orders.push({
      side: "buy",
      mint,
      quote_lamports: BigInt(Math.round(amountSol * LAMPORTS)),
      max_slippage_bps: ADD_SLIPPAGE_BPS,
    });
    buyBudgetSol -= amountSol + txFeeSol;
  }

  let committed = state.committedPositionCount();
  const maxPositions = state.hello.caps.max_open_positions;
  for (const mint of tradedMints) {
    if (orders.length >= maxOrders) break;
    if (committed >= maxPositions) break;
    if (state.positions.has(mint)) continue;
    if (hasPendingSide(state, mint, "buy") || hasPendingSide(state, mint, "sell")) continue;
    const cooldown = cooldownUntil.get(mint);
    if (cooldown !== undefined && batch.slot < cooldown) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    if (Number(curve.real_quote_reserves) / LAMPORTS < MIN_REAL_SOL) continue;
    if (!dipBounceSignal(mint)) continue;
    const capSol = (Number(state.maxBuyLamports(mint)) / LAMPORTS) * CAP_FRACTION;
    let amountSol = Math.min(ENTRY_STAKE_SOL, capSol, buyBudgetSol - txFeeSol);
    if (amountSol < MIN_BUY_SOL) continue;
    amountSol = Math.floor(amountSol * LAMPORTS) / LAMPORTS;
    if (amountSol < MIN_BUY_SOL) continue;
    orders.push({
      side: "buy",
      mint,
      quote_lamports: BigInt(Math.round(amountSol * LAMPORTS)),
      max_slippage_bps: ENTRY_SLIPPAGE_BPS,
    });
    buyBudgetSol -= amountSol + txFeeSol;
    committed += 1;
  }

  return orders;
}

await runBot({ onBatch });
