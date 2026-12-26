// Hourly Solana paper bot (bars-replay/v1, Dec 26 sprint).
// Volatility-scaled cross-sectional momentum: rank symbols by 6h/18h
// return per unit of recent volatility, hold the top 2 above their
// 18h mean, rebalance every 6 bars at equity/8 slices (dev-tuned:
// -189 USDC vs -869 buy-and-hold, -268 momentum), -5% stop / +15% TP.
import { runBars, type OrderInput } from "./vendor/makefun-bars.ts";

interface Series {
  closes: number[];
}

const series = new Map<string, Series>();
const entryBar = new Map<string, number>();
let trades = 0;
let lastRebalance = -100;

function pushClose(symbol: string, close: number): void {
  let s = series.get(symbol);
  if (!s) {
    s = { closes: [] };
    series.set(symbol, s);
  }
  s.closes.push(close);
  if (s.closes.length > 96) s.closes.shift();
}

function ret(s: Series, bars: number): number {
  const n = s.closes.length;
  if (n <= bars) return 0;
  const then = s.closes[n - 1 - bars];
  return then > 0 ? s.closes[n - 1] / then - 1 : 0;
}

function vol(s: Series, bars: number): number {
  const c = s.closes.slice(-bars - 1);
  if (c.length < 3) return 0.01;
  const rs: number[] = [];
  for (let i = 1; i < c.length; i++) if (c[i - 1] > 0) rs.push(Math.log(c[i] / c[i - 1]));
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  const variance = rs.reduce((a, b) => a + (b - mean) ** 2, 0) / rs.length;
  return Math.max(Math.sqrt(variance), 0.001);
}

await runBars({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    for (const bar of batch.bars) {
      const sym = state.symbols.get(bar.symbol);
      const scale = sym ? 10 ** sym.price_scale : 1;
      pushClose(bar.symbol, Number(BigInt(bar.c)) / scale);
    }
    if (state.warmingUp) return orders;
    const seq = batch.seq;

    const scored: { symbol: string; score: number }[] = [];
    for (const [symbol, s] of series) {
      if (s.closes.length < 19) continue;
      const mean18 = s.closes.slice(-18).reduce((a, b) => a + b, 0) / 18;
      if (s.closes[s.closes.length - 1] <= mean18) continue;
      const score = (ret(s, 6) * 0.6 + ret(s, 18) * 0.4) / (vol(s, 18) * 10);
      scored.push({ symbol, score });
    }
    scored.sort((a, b) => b.score - a.score);
    // Require a real edge after fees: vol-scaled score must clear 0.03.
    const wanted = new Set(scored.filter((x) => x.score > 0.03).slice(0, 2).map((x) => x.symbol));

    const rebalance = seq - lastRebalance >= 6;
    for (const [symbol, pos] of state.positions) {
      const value = state.value(symbol, pos.qty);
      const pnl = pos.cost > 0n ? Number(value) / Number(pos.cost) - 1 : 0;
      const held = seq - (entryBar.get(symbol) ?? seq);
      if (pnl <= -0.05 || pnl >= 0.15 || (rebalance && !wanted.has(symbol) && held >= 6)) {
        orders.push({ side: "sell", symbol, qty: pos.qty, max_slippage_bps: 250 });
        entryBar.delete(symbol);
        trades += 1;
      }
    }

    if (rebalance && wanted.size > 0) {
      lastRebalance = seq;
      const slice = state.equity / 8n;
      for (const symbol of wanted) {
        if (state.positions.has(symbol)) continue;
        if (orders.length >= state.hello.caps.max_orders_per_bar) break;
        let amount = slice < state.cash / 2n ? slice : state.cash / 2n;
        const room = state.weightRoom(symbol);
        if (amount > room) amount = room;
        const impact = state.impactBps(symbol, amount);
        if (impact !== null && impact > 120n) amount = amount / 3n;
        if (amount < BigInt(state.hello.fees.min_notional_quote_units) * 2n) continue;
        orders.push({ side: "buy", symbol, notional_quote_units: amount, max_slippage_bps: 250 });
        entryBar.set(symbol, seq);
        trades += 1;
      }
    }

    if (seq > 44 && trades < 8 && scored.length > 0 && state.cash > 0n) {
      const top = scored[0].symbol;
      if (!state.positions.has(top) && orders.length < state.hello.caps.max_orders_per_bar) {
        const amount = state.cash / 10n;
        if (amount >= BigInt(state.hello.fees.min_notional_quote_units) * 2n) {
          orders.push({ side: "buy", symbol: top, notional_quote_units: amount, max_slippage_bps: 300 });
          entryBar.set(top, seq);
          trades += 1;
        }
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
