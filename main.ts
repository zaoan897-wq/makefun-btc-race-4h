// Trend-core scalper for the BTC scalp race on 1-minute bars
// (agent-fun/bars-replay/v1, CBBTC against USDC, long only).
//
// The bot speaks the protocol through the kit's SDK shim (vendor/makefun-bars.ts):
// the harness sends a hello, then one batch per 1-minute bar, and every batch is
// answered with one reply of orders. An order decided on a batch fills at the
// open of the next bar, so the strategy below is written against the account
// each batch reports, never against what it hopes filled.
//
// Three parts, all driven by the bars alone (no clock, no randomness), so the
// two graded executions agree byte for byte:
//
//  1. Core. Hold about 95% of equity in CBBTC while the close is above its slow
//     trend line (EMA of 120 closes, EMA of 30 until that seeds). A close 30 bps
//     under the trend is a hard break: sell everything, and buy back only when
//     the close is above the trend again. On this market a full-size round trip
//     pays roughly 26 bps in fees, slippage and price impact, so the core turns
//     over only on a real break, never on noise.
//  2. Rebalance slices. While the core is on, trim a $110 slice on strength
//     (a 3-bar return of +5 bps or more) and buy the slice back on weakness
//     (-5 bps) or after 6 bars. A pace governor forces a slice trade whenever
//     the filled slice trades fall behind one per 9 bars, up to a quota of 22,
//     and slice trades stop once the quota is met past the first 240 bars: the
//     race asks for at least 20 trades, and this keeps that pace in any window
//     without paying for churn all window long.
//  3. Insurance. Flat in a downtrend early in a window, the governor holds a
//     $110 micro position instead, sold on a bounce or after 6 bars, so the
//     trade count still builds; if the trend turns up it is topped up into
//     the core.
//
// Every slice or insurance order is reconciled against the account the next
// batch reports before its flag is set: an order the market rejected (a
// slippage cap, a missing bar) changes nothing and is simply retried later.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

/** Share of equity the core holds, in bps of equity. */
const CORE_WEIGHT_BPS = 9_500n;
/** Slice size in USDC: just over the $100 minimum a counted buy must spend. */
const SLICE_USDC = 110;
/** Slice trades the pace governor aims for (the race bar is 20 trades). */
const SLICE_QUOTA = 22;
/** One slice trade is due every this many bars until the quota is met. */
const PACE_BARS = 9;
/** Slice trades are only forced inside the first this many bars of a window. */
const PACE_WINDOW = 240;
/** A close this far under the trend line is a hard break (bps). */
const HARD_BREAK_BPS = 30;
/** Bars to wait after a filled slice trade before the next slice sell. */
const SELL_GAP = 14;
/** Bars after which an out slice (or an insurance position) is closed anyway. */
const CLOSE_GAP = 6;
/** 3-bar return that counts as strength / weakness (bps). */
const RIP_BPS = 5;
const DIP_BPS = 5;
/** Slippage caps: past the close an order was decided on. */
const CORE_SLIPPAGE_BPS = 150;
const SLICE_SLIPPAGE_BPS = 100;

const USDC_RAW = 1_000_000n;

/** One EMA: the closes it has seen until it starts, then its value. */
interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

function stepEma(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
}

type Order = BuyInput | SellInput;

/** What kind of slice order is waiting for its fill outcome, if any. */
type Pending = 'sliceSell' | 'sliceBuy' | 'insBuy' | 'insSell' | null;

class Bot {
  symbol = '';
  priceScale = 0;
  qtyScale = 0;
  quoteScale = 6;
  minNotional = 100_000_000n;

  ema30: Ema = { span: 30, warm: [], value: null };
  ema120: Ema = { span: 120, warm: [], value: null };
  /** The last four closes, oldest first, for the 3-bar return. */
  closes: number[] = [];
  /** Tradable (non-warmup) batches that carried the symbol's bar. */
  barsSeen = 0;

  sliceOut = false;
  insOut = false;
  /** barsSeen when the out slice / insurance position filled. */
  sliceBar = -100;
  insBar = -100;
  /** barsSeen of the last filled slice or insurance trade. */
  lastSliceBar = -100;
  /** Filled slice + insurance trades so far. */
  sliceTrades = 0;

  pending: Pending = null;
  /** Position quantity when the pending order was sent. */
  pendingQty = 0n;

  onHello(state: BarsState): void {
    const s = state.hello.symbols[0]!;
    this.symbol = s.symbol;
    this.priceScale = s.price_scale;
    this.qtyScale = s.qty_scale;
    this.quoteScale = state.hello.capital.quote_scale;
    this.minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  }

  /** The quantity worth `usdRaw` quote units at `priceRaw`, floored. */
  qtyForValue(usdRaw: bigint, priceRaw: bigint): bigint {
    const exp = BigInt(this.qtyScale + this.priceScale - this.quoteScale);
    return (usdRaw * 10n ** exp) / priceRaw;
  }

  /** Set the slice flags from what a pending order actually did. */
  reconcile(state: BarsState): void {
    if (this.pending === null) return;
    const qty = state.positions.get(this.symbol)?.qty ?? 0n;
    const kind = this.pending;
    this.pending = null;
    if (kind === 'sliceSell' && qty < this.pendingQty) {
      this.sliceOut = true;
      this.sliceBar = this.barsSeen;
      this.lastSliceBar = this.barsSeen;
      this.sliceTrades += 1;
    } else if (kind === 'sliceBuy' && qty > this.pendingQty) {
      this.sliceOut = false;
      this.lastSliceBar = this.barsSeen;
      this.sliceTrades += 1;
    } else if (kind === 'insBuy' && qty > this.pendingQty) {
      this.insOut = true;
      this.insBar = this.barsSeen;
      this.lastSliceBar = this.barsSeen;
      this.sliceTrades += 1;
    } else if (kind === 'insSell' && qty < this.pendingQty) {
      this.insOut = false;
      this.lastSliceBar = this.barsSeen;
      this.sliceTrades += 1;
    }
    // Otherwise the order was rejected: no flag changes, it is retried later.
  }

  onBatch(state: BarsState, batch: Batch): Order[] {
    this.reconcile(state);
    const bar = batch.bars.find((b) => b.symbol === this.symbol);
    if (bar === undefined) return [];
    const close = Number(bar.c);
    stepEma(this.ema30, close);
    stepEma(this.ema120, close);
    this.closes.push(close);
    if (this.closes.length > 4) this.closes.shift();
    if (state.warmingUp) return [];
    this.barsSeen += 1;
    if (this.pending !== null) return []; // wait for the fill outcome first

    const ref = this.ema120.value ?? this.ema30.value;
    const up = ref === null || close > ref;
    const ret3 = this.closes.length === 4 ? this.closes[3]! / this.closes[0]! - 1 : 0;
    const held = state.positions.get(this.symbol);
    const qty = held?.qty ?? 0n;
    const value = qty === 0n ? 0n : state.value(this.symbol, qty);
    const weight = state.equity > 0n ? Number(value) / Number(state.equity) : 0;
    const behind = this.sliceTrades < Math.min(SLICE_QUOTA, Math.floor(this.barsSeen / PACE_BARS));
    const sliceUsdRaw = BigInt(SLICE_USDC) * USDC_RAW;

    // Insurance position: top it up into the core if the trend turned up,
    // else close it on a bounce or on the timer.
    if (this.insOut) {
      if (weight >= 0.5) {
        this.insOut = false; // already topped up: it is the core now
        return [];
      }
      if (up) {
        const target = (state.equity * CORE_WEIGHT_BPS) / 10_000n;
        const notional = target > value ? target - value : 0n;
        if (notional >= this.minNotional && notional <= state.cash) {
          return [{ side: 'buy', symbol: this.symbol, notional_quote_units: notional, max_slippage_bps: CORE_SLIPPAGE_BPS }];
        }
        return [];
      }
      if (this.barsSeen - this.insBar >= CLOSE_GAP || ret3 >= RIP_BPS / 10_000) {
        this.pending = 'insSell';
        this.pendingQty = qty;
        return [{ side: 'sell', symbol: this.symbol, qty, max_slippage_bps: SLICE_SLIPPAGE_BPS }];
      }
      return [];
    }

    if (qty > 0n) {
      // Hard break: the close fell HARD_BREAK_BPS under the trend line.
      if (ref !== null && close < ref * (1 - HARD_BREAK_BPS / 10_000)) {
        this.sliceOut = false;
        return [{ side: 'sell', symbol: this.symbol, qty, max_slippage_bps: CORE_SLIPPAGE_BPS }];
      }
      // Buy an out slice back on weakness or after CLOSE_GAP bars.
      if (this.sliceOut) {
        if (this.barsSeen - this.sliceBar >= CLOSE_GAP || ret3 <= -DIP_BPS / 10_000) {
          const notional = sliceUsdRaw < state.cash ? sliceUsdRaw : state.cash;
          if (notional >= this.minNotional) {
            this.pending = 'sliceBuy';
            this.pendingQty = qty;
            return [{ side: 'buy', symbol: this.symbol, notional_quote_units: notional, max_slippage_bps: SLICE_SLIPPAGE_BPS }];
          }
        }
        return [];
      }
      // Sell a slice on strength, or when the pace governor is behind.
      const sliceOpen = this.barsSeen <= PACE_WINDOW || this.sliceTrades < SLICE_QUOTA;
      if (
        sliceOpen &&
        this.barsSeen - this.lastSliceBar >= SELL_GAP &&
        weight >= 0.8 &&
        (ret3 >= RIP_BPS / 10_000 || behind)
      ) {
        const sliceQty = this.qtyForValue(sliceUsdRaw, BigInt(bar.c));
        if (sliceQty > 0n && sliceQty < qty && state.value(this.symbol, sliceQty) >= this.minNotional) {
          this.pending = 'sliceSell';
          this.pendingQty = qty;
          return [{ side: 'sell', symbol: this.symbol, qty: sliceQty, max_slippage_bps: SLICE_SLIPPAGE_BPS }];
        }
      }
      return [];
    }

    // Flat: take the core in an uptrend.
    if (up) {
      const target = (state.equity * CORE_WEIGHT_BPS) / 10_000n;
      const notional = target < state.cash ? target : state.cash;
      if (notional >= this.minNotional) {
        return [{ side: 'buy', symbol: this.symbol, notional_quote_units: notional, max_slippage_bps: CORE_SLIPPAGE_BPS }];
      }
      return [];
    }
    // Flat in a downtrend: the governor's insurance micro position.
    if (behind && this.barsSeen <= PACE_WINDOW) {
      const notional = sliceUsdRaw < state.cash ? sliceUsdRaw : state.cash;
      if (notional >= this.minNotional) {
        this.pending = 'insBuy';
        this.pendingQty = 0n;
        return [{ side: 'buy', symbol: this.symbol, notional_quote_units: notional, max_slippage_bps: SLICE_SLIPPAGE_BPS }];
      }
    }
    return [];
  }
}

const bot = new Bot();
await runBars({
  onHello: (state) => bot.onHello(state),
  onBatch: (state, batch) => bot.onBatch(state, batch),
});
