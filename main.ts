// Quiet Harbor Dip Ledger — hourly Solana bars bot (agent-fun/bars-replay/v1).
//
// Idea, in one breath: stay almost fully invested in the whole basket so a
// rising tape never leaves us in cash, but lean the spare weight toward the
// names that have been beaten down over the last day (oversold, calmer tape)
// instead of chasing yesterday's winners. Rebalance rarely, only on moves
// big enough to pay their fees, and trim exposure only if our own equity
// drawdown gets deep. Deterministic: no clock, no randomness, no network.

type SymInfo = { symbol: string; priceScale: number; qtyScale: number };
type Bar = { symbol: string; t: number; o: string; h: string; l: string; c: string };
type Position = { symbol: string; qty: string; cost_quote_units: string };
type Fill = { status: string; reason: string | null };

const FLOOR = 0.105; // every name keeps at least this weight
const TOP_K = 3; // spare weight leans to the 3 most oversold calm names
const CAP = 0.23; // safely under the 25% per-position cap, even if price jumps
const REBAL_EVERY = 18; // bars between rebalances (anti-churn)
const MIN_DELTA = 0.04; // ignore target moves under 4% of equity
const MOM_HOURS = 24; // lookback for the dip score
const MAX_SLIPPAGE_BPS = 60;

let symbols: SymInfo[] = [];
let quoteScale = 6;
let warmupBars = 0;
let deployed = false;
let pendingBuys = false; // sells sent last bar; buys go out once cash lands
let lastRebalSeq = -1000000;
let filledTrades = 0;
let orderCounter = 0;
let peakEquity = 0;
const closes = new Map<string, number[]>();
const opens = new Map<string, number[]>();
const lastClose = new Map<string, number>();

function priceOf(info: SymInfo, raw: string): number {
  return Number(raw) / 10 ** info.priceScale;
}

// Score: beaten-down over 24h is good, oversold RSI is good, wild tape is bad.
function dipScore(symbol: string): number {
  const cs = closes.get(symbol) ?? [];
  const os = opens.get(symbol) ?? [];
  const i = cs.length - 1;
  if (i < 2) return 0;
  const hist = Math.min(i + 1, MOM_HOURS);
  const mom = Math.log(cs[i] / os[i - hist + 1]);
  let gain = 0;
  let loss = 0;
  const rsiN = Math.min(14, i);
  for (let k = 0; k < rsiN; k++) {
    const d = Math.log(cs[i - k] / cs[i - k - 1]);
    if (d > 0) gain += d;
    else loss -= d;
  }
  const rsi = loss === 0 ? 100 : 100 - 100 / (1 + gain / Math.max(loss, 1e-9));
  const rets: number[] = [];
  for (let k = 0; k < Math.min(24, i); k++) rets.push(Math.log(cs[i - k] / cs[i - k - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / Math.max(1, rets.length);
  const vol = Math.sqrt(rets.reduce((a, r) => a + (r - mean) ** 2, 0) / Math.max(1, rets.length)) + 1e-6;
  const bounce = rsi < 35 ? 0.004 * ((35 - rsi) / 35) : 0;
  return -0.5 * (mom / Math.sqrt(hist)) + 0.006 * ((50 - rsi) / 50) - 0.22 * vol + bounce;
}

function targetWeights(equity: number): Map<string, number> {
  // Drawdown brake: only a deep fall in our own equity cuts exposure.
  let exposure = 1;
  if (peakEquity > 0 && equity < peakEquity * 0.88) exposure = 0.65;
  const scored = symbols
    .map((s) => ({ symbol: s.symbol, score: dipScore(s.symbol) }))
    .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  const weights = new Map<string, number>();
  for (const s of symbols) weights.set(s.symbol, FLOOR * exposure);
  const spare = exposure - FLOOR * exposure * symbols.length;
  const top = scored.slice(0, TOP_K);
  const raw = top.map((t) => Math.exp(0.7 * (t.score - top[top.length - 1].score) * 10));
  const total = raw.reduce((a, b) => a + b, 0);
  top.forEach((t, idx) => {
    weights.set(t.symbol, Math.min(CAP, (weights.get(t.symbol) ?? 0) + (spare * raw[idx]) / total));
  });
  return weights;
}

function decide(msg: any): object[] {
  const seq: number = msg.seq;
  for (const bar of msg.bars as Bar[]) {
    const info = symbols.find((s) => s.symbol === bar.symbol);
    if (!info) continue;
    if (!closes.has(bar.symbol)) {
      closes.set(bar.symbol, []);
      opens.set(bar.symbol, []);
    }
    closes.get(bar.symbol)!.push(priceOf(info, bar.c));
    opens.get(bar.symbol)!.push(priceOf(info, bar.o));
    lastClose.set(bar.symbol, priceOf(info, bar.c));
  }
  for (const fill of (msg.fills ?? []) as Fill[]) {
    if (fill.status === "filled") filledTrades++;
    // If the harness says we traded during warmup, forget the deployment
    // so the next batch retries instead of waiting out the rebalance gap.
    if (fill.status === "rejected" && fill.reason === "warmup") {
      deployed = filledTrades > 0;
      lastRebalSeq = -1000000;
    }
  }
  const equityMicro = Number(msg.account.equity_quote_units);
  const equity = equityMicro / 10 ** quoteScale;
  peakEquity = Math.max(peakEquity, equity);
  if (seq < warmupBars) return [];
  const lateForce = seq >= 48 && filledTrades < 9 && deployed;
  if (deployed && seq - lastRebalSeq < REBAL_EVERY && !lateForce && !pendingBuys) return [];

  const weights = targetWeights(equity);
  const held = new Map<string, Position>();
  for (const p of msg.account.positions as Position[]) held.set(p.symbol, p);
  const minDelta = lateForce ? 0.015 : MIN_DELTA;
  const sells: object[] = [];
  const buys: { symbol: string; notional: number }[] = [];
  let expectedProceeds = 0;
  for (const info of symbols) {
    const px = lastClose.get(info.symbol) ?? 0;
    if (px <= 0) continue;
    const pos = held.get(info.symbol);
    const qtyRaw = pos ? Number(pos.qty) : 0;
    const heldValue = (qtyRaw / 10 ** info.qtyScale) * px;
    const wantValue = (weights.get(info.symbol) ?? 0) * equity;
    const delta = wantValue - heldValue;
    if (Math.abs(delta) < Math.max(minDelta * equity, 25)) continue;
    if (delta < 0 && qtyRaw > 0) {
      const sellValue = Math.min(-delta, heldValue);
      const sellQtyRaw = Math.floor((sellValue / px) * 10 ** info.qtyScale);
      if (sellQtyRaw <= 0) continue;
      expectedProceeds += sellValue * 0.998;
      sells.push({
        side: "sell",
        client_id: `qh-${orderCounter++}`,
        symbol: info.symbol,
        qty: String(sellQtyRaw),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    } else if (delta > 0) {
      buys.push({ symbol: info.symbol, notional: delta });
    }
  }
  if (sells.length === 0 && buys.length === 0) {
    if (!deployed) return [];
    lastRebalSeq = seq; // nothing worth paying fees for; wait for next window
    return [];
  }
  const cash = Number(msg.account.cash_quote_units) / 10 ** quoteScale;
  // Buys are checked against cash on hand, not same-batch sell proceeds,
  // so when a rebalance needs both sides, sells go first and the buys
  // follow next bar once the cash has landed.
  if (sells.length > 0 && buys.length > 0 && cash < 200) {
    pendingBuys = true;
    deployed = true;
    lastRebalSeq = seq;
    return sells.slice(0, 16);
  }
  pendingBuys = false;
  void expectedProceeds;
  let spendable = cash * 0.99;
  const orders: object[] = [...sells];
  for (const buy of buys) {
    const notional = Math.min(buy.notional, spendable);
    if (notional < 25) continue;
    spendable -= notional;
    orders.push({
      side: "buy",
      client_id: `qh-${orderCounter++}`,
      symbol: buy.symbol,
      notional_quote_units: String(Math.floor(notional * 10 ** quoteScale)),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
  }
  if (orders.length > 0) {
    deployed = true;
    lastRebalSeq = seq;
  }
  return orders.slice(0, 16);
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let nl = buffer.indexOf("\n");
  while (nl >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    nl = buffer.indexOf("\n");
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === "hello") {
      symbols = (msg.symbols as any[]).map((s) => ({
        symbol: s.symbol,
        priceScale: s.price_scale,
        qtyScale: s.qty_scale,
      }));
      quoteScale = msg.capital.quote_scale;
      warmupBars = msg.warmup_bars ?? 0;
    } else if (msg.type === "batch") {
      const orders = decide(msg);
      process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
    }
    // "done" needs no reply.
  }
});
