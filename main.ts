// stocks-race-24h-20261202-0400 — equal-weight core with light rebalancing
// and a slow crash filter.
//
// Idea, in one paragraph: the dev window is a slow grind up with
// mean-reverting one-minute noise, and a full round trip costs ~42 bps, so
// every fast timing rule I tested on the dev data (EMA crosses, 30/60-bar
// momentum rotation, mean reversion) lost money to fees. The edge here is
// therefore to stay invested and let the drift work, while (a) rebalancing
// often enough in small size to clear the 20-trade guardrail, and (b)
// stepping aside only when an asset is in a genuine multi-hour slide, so a
// falling race window does not ride the bot to zero. Nothing here chases a
// single bar: every decision uses closes only, and every threshold has
// hysteresis so the bot cannot whipsaw itself.
//
// Rules:
//   * First batch: spend the cash in four equal slices, one per asset.
//   * Every 6th batch: rebalance each asset toward an equal share of equity
//     among the assets currently "active". A leg trades only when it is at
//     least $0.50 off target and at least $1.00 in size (the harness floor).
//   * Crash filter: an asset goes inactive while its trailing 720-bar
//     (12-hour) return is below -4%; it comes back only once that return
//     is above -1.5%. While inactive its target is zero, so the bot sells
//     out of it and spreads the cash over the assets still active. The
//     thresholds are deliberately deep and slow: on the dev window a -2%
//     four-hour dip in NVDAX recovered in full, and exiting on it cost
//     ~$2.30, so this filter only fires on a genuine multi-hour slide,
//     never on ordinary noise.
//   * Buys are capped by cash on hand and by the 50%-of-equity position cap;
//     sells never exceed the holding, and a sale that would leave dust
//     empties the position instead.
//   * Deterministic: closes only, fixed thresholds, no clock, no randomness,
//     no environment. Two runs on the same bars answer identically.
//
// Amounts are micro-USDC (quote units, 10^-6 USDC) as bigints; signal math
// uses plain floats derived from the closes, which never feeds an order
// amount except through the bigint conversions below.

import { runBars } from "./vendor/makefun-bars.ts";
import type { BarsState, Batch, OrderInput } from "./vendor/makefun-bars.ts";

// --- fixed knobs (tuned on the dev window, see README) --------------------
const REBALANCE_EVERY = 6; // batches between rebalances
const DEVIATION_FLOOR = 500_000n; // $0.50: ignore smaller drift off target
const MIN_TRADE = 1_000_000n; // $1.00: the harness minimum notional
const FILTER_LOOKBACK = 720; // bars for the crash filter (12 hours)
const FILTER_EXIT = -0.04; // 720-bar return below this -> inactive
const FILTER_REENTER = -0.015; // 720-bar return above this -> active again
const MAX_SLIPPAGE_BPS = 150; // 1.5%: fills run ~5 bps + small impact

// --- per-symbol signal state ----------------------------------------------
const closes = new Map<string, number[]>(); // closes in USDC, oldest first
const active = new Map<string, boolean>(); // crash-filter state per symbol

function priceOf(state: BarsState, symbol: string): number | null {
  const close = state.close(symbol);
  if (close === null) return null;
  const meta = state.symbols.get(symbol);
  if (meta === undefined) return null;
  return Number(close) / 10 ** meta.price_scale;
}

function trailingReturn(symbol: string): number | null {
  const hist = closes.get(symbol);
  if (hist === undefined || hist.length <= FILTER_LOOKBACK) return null;
  const now = hist[hist.length - 1];
  const then = hist[hist.length - 1 - FILTER_LOOKBACK];
  if (then <= 0) return null;
  return now / then - 1;
}

// Raw token units for a quote value at the latest close, truncated.
function qtyForValue(state: BarsState, symbol: string, quote: bigint): bigint {
  const close = state.close(symbol);
  const meta = state.symbols.get(symbol);
  if (close === null || meta === undefined || close === 0n) return 0n;
  const quoteScale = BigInt(state.hello.capital.quote_scale);
  const num = quote * 10n ** BigInt(meta.qty_scale + meta.price_scale);
  const den = close * 10n ** quoteScale;
  return num / den;
}

await runBars({
  onHello(state) {
    for (const symbol of state.symbols.keys()) {
      closes.set(symbol, []);
      active.set(symbol, true);
    }
  },

  onBatch(state: BarsState, _batch: Batch): OrderInput[] {
    if (state.warmingUp) return [];
    const symbols = [...state.symbols.keys()];

    // Record this batch's closes before deciding anything.
    for (const symbol of symbols) {
      const price = priceOf(state, symbol);
      if (price !== null) closes.get(symbol)!.push(price);
    }

    // First batch: four equal slices of the cash.
    if (state.seq === 0) {
      const orders: OrderInput[] = [];
      let cashLeft = state.cash;
      const slice = state.cash / BigInt(symbols.length);
      for (const symbol of symbols) {
        if (state.close(symbol) === null) continue;
        const spend = slice <= cashLeft ? slice : cashLeft;
        if (spend < MIN_TRADE) continue;
        const room = state.weightRoom(symbol);
        const notional = spend <= room ? spend : room;
        if (notional < MIN_TRADE) continue;
        cashLeft -= notional;
        orders.push({
          side: "buy",
          symbol,
          notional_quote_units: notional,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
      return orders;
    }

    if (state.seq % REBALANCE_EVERY !== 0) return [];

    // Slow crash filter with hysteresis: exit on a real slide, re-enter
    // only after the slide has clearly turned.
    for (const symbol of symbols) {
      const ret = trailingReturn(symbol);
      if (ret === null) continue;
      if (ret < FILTER_EXIT) active.set(symbol, false);
      else if (ret > FILTER_REENTER) active.set(symbol, true);
    }
    const live = symbols.filter((s) => active.get(s) === true);
    const targetEach =
      live.length > 0 ? state.equity / BigInt(live.length) : 0n;

    const orders: OrderInput[] = [];
    let cashLeft = state.cash;
    for (const symbol of symbols) {
      const close = state.close(symbol);
      if (close === null) continue;
      const held = state.positions.get(symbol);
      const heldQty = held === undefined ? 0n : held.qty;
      const current = state.value(symbol, heldQty);
      const target = live.includes(symbol) ? targetEach : 0n;
      const diff = target - current; // > 0: buy, < 0: sell

      if (diff >= DEVIATION_FLOOR && diff >= MIN_TRADE) {
        // Buy, capped by cash, the position cap, and what is left to spend.
        const room = state.weightRoom(symbol);
        let notional = diff <= room ? diff : room;
        if (notional > cashLeft) notional = cashLeft;
        if (notional < MIN_TRADE) continue;
        cashLeft -= notional;
        orders.push({
          side: "buy",
          symbol,
          notional_quote_units: notional,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      } else if (diff <= -DEVIATION_FLOOR && -diff >= MIN_TRADE) {
        // Sell the excess value; empty the position instead of leaving dust.
        let qty = qtyForValue(state, symbol, -diff);
        if (qty <= 0n) continue;
        if (qty >= heldQty) {
          qty = heldQty;
        } else if (heldQty - qty <= heldQty / 1000n) {
          qty = heldQty; // remainder under 0.1% of the holding: empty it
        }
        // Recompute: if rounding left the sale under the $1 floor, empty it.
        if (qty > 0n && qty < heldQty) {
          const saleValue = state.value(symbol, qty);
          if (saleValue < MIN_TRADE) qty = heldQty;
        }
        if (qty <= 0n) continue;
        orders.push({
          side: "sell",
          symbol,
          qty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
    }
    return orders;
  },
});
