// Polar Night Oversold Rotation — bars-replay/v1 hourly Solana bot.
//
// Idea: on hourly bars the cross-section mean-reverts more reliably than it
// trends, so this bot buys relative weakness instead of chasing breakouts.
// Every 12 bars it ranks the seven symbols by an oversold score (the negative
// of 9h and 24h log momentum and of a 16h regression-slope trend, each
// cross-sectionally z-scored) and holds the five most oversold names,
// weighted by a soft-max of the score tilted toward lower volatility.
// Total exposure follows the market regime: the median 18h return across the
// universe plus breadth (how many names rose over 9h) scales exposure
// between 12% and 95%, so a broad advance is mostly owned (cash drag is what
// loses to buy-and-hold in a rising tape) while a broad decline is mostly
// sat out. A wide chandelier trailing stop (8 x 1.4 x hourly volatility
// below the peak close since entry) cuts a name that keeps falling instead
// of reverting, with a 4-bar cooldown before it can be re-bought.
//
// Mechanics that matter under this harness:
//  - Orders decided on bar k fill at bar k+1's open; a sell's proceeds never
//    fund a buy in the same reply, so when a rebalance both sells and wants
//    to buy beyond the cash on hand, the buy side is stored and sent on the
//    next bar once the sell proceeds have landed.
//  - A 6%-of-equity no-trade band keeps rotation churn (10 bps fee + 5 bps
//    slippage + pool impact per side) from eating the reversion edge.
//  - Buys are skipped when modelled pool impact exceeds 60 bps, capped by
//    the harness weight room, and funded only from cash already held.
//  - A drawdown brake halves exposure past 10% drawdown and caps it at 5%
//    past 16%, keeping the 25% guardrail far away.
//  - Cold start: the first rebalance is at bar 6 (lookbacks adapt to the
//    history available), and a late probe guarantees the 8-trade minimum
//    in a flat tape. Deterministic: no clock, no randomness, no network.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const FIRST_BAR = 6; // first rebalance; lookbacks adapt before 24 bars exist
const REBALANCE_EVERY = 12;
const HOLD_COUNT = 5;
const BAND = 0.06; // no-trade band, fraction of equity
const WEIGHT_CAP = 0.245; // under the 2500 bps harness cap
const TEMP = 0.9; // soft-max temperature over the oversold score
const TRAIL_MULT = 8; // chandelier distance in units of 1.4 x hourly vol
const COOLDOWN = 4;
const BUY_SLIPPAGE_BPS = 180;
const SELL_SLIPPAGE_BPS = 300;
const MAX_IMPACT_BPS = 60n;
const MIN_TRADE_USD = 50;

interface Features {
  close: number;
  mom9: number;
  mom18: number;
  mom24: number;
  vol: number;
  trend: number;
  score: number;
}

const closes = new Map<string, number[]>();
const peakClose = new Map<string, number>();
const entryBar = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
let lastRebalance = -1000;
let pendingTarget: Map<string, number> | null = null;
let filledTrades = 0;
let equityPeak = 0;
let lastProbe = -1000;

function mean(xs: number[]): number {
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

function pstdev(xs: number[]): number {
  const m = mean(xs);
  return Math.sqrt(mean(xs.map((x) => (x - m) * (x - m))));
}

function zScores(xs: number[]): number[] {
  const m = mean(xs);
  const sd = pstdev(xs) || 1e-9;
  return xs.map((x) => (x - m) / sd);
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** Log return over k bars, adapting to however much history exists. */
function momentum(hist: number[], k: number): number | null {
  const kk = Math.min(k, hist.length - 1);
  if (kk < 2) return null;
  return Math.log(hist[hist.length - 1]! / hist[hist.length - 1 - kk]!);
}

function featuresFor(symbol: string): Omit<Features, 'score'> | null {
  const hist = closes.get(symbol);
  if (!hist || hist.length < 3) return null;
  const mom9 = momentum(hist, 9);
  const mom18 = momentum(hist, 18);
  const mom24 = momentum(hist, 24);
  if (mom9 === null || mom18 === null || mom24 === null) return null;
  const rets: number[] = [];
  for (let j = Math.max(1, hist.length - 12); j < hist.length; j++) {
    rets.push(Math.log(hist[j]! / hist[j - 1]!));
  }
  const vol = Math.max(rets.length > 3 ? pstdev(rets) : 0.008, 0.002);
  // Least-squares slope of log close over the last 16 bars (or fewer).
  const L = Math.min(16, hist.length);
  const ys = hist.slice(hist.length - L).map((c) => Math.log(c));
  const mx = (L - 1) / 2;
  const my = mean(ys);
  let num = 0;
  let den = 0;
  for (let j = 0; j < L; j++) {
    num += (j - mx) * (ys[j]! - my);
    den += (j - mx) * (j - mx);
  }
  const slope = den > 0 ? num / den : 0;
  return { close: hist[hist.length - 1]!, mom9, mom18, mom24, vol, trend: slope / vol };
}

await runBars({
  onBatch(state, batch) {
    const seq = state.seq;
    const scaleOf = new Map(state.hello.symbols.map((s) => [s.symbol, 10 ** s.price_scale]));
    for (const bar of batch.bars) {
      const hist = closes.get(bar.symbol) ?? [];
      hist.push(Number(BigInt(bar.c)) / scaleOf.get(bar.symbol)!);
      closes.set(bar.symbol, hist);
    }
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;

    const equityUsd = Number(state.equity) / 1e6;
    equityPeak = Math.max(equityPeak, equityUsd);
    const heldUsd = (symbol: string): number =>
      Number(state.value(symbol, state.positions.get(symbol)?.qty ?? 0n)) / 1e6;

    // Track entries, peaks and exits for the trailing stop and cooldown.
    for (const { symbol } of state.hello.symbols) {
      const qty = state.positions.get(symbol)?.qty ?? 0n;
      const hist = closes.get(symbol);
      const close = hist?.[hist.length - 1];
      if (qty > 0n && close !== undefined) {
        if (!entryBar.has(symbol)) {
          entryBar.set(symbol, seq);
          peakClose.set(symbol, close);
        } else {
          peakClose.set(symbol, Math.max(peakClose.get(symbol) ?? close, close));
        }
      } else if (entryBar.has(symbol)) {
        entryBar.delete(symbol);
        peakClose.delete(symbol);
        cooldownUntil.set(symbol, seq + COOLDOWN);
      }
    }

    if (state.warmingUp) return [];
    const orders: OrderInput[] = [];
    const stopped = new Set<string>();

    // Feature table and oversold scores for every priced symbol.
    const feats = new Map<string, Features>();
    const raw = state.hello.symbols
      .map((s) => s.symbol)
      .map((symbol) => ({ symbol, f: featuresFor(symbol) }))
      .filter((x): x is { symbol: string; f: Omit<Features, 'score'> } => x.f !== null);
    if (raw.length >= 3) {
      const z9 = zScores(raw.map((x) => x.f.mom9));
      const z24 = zScores(raw.map((x) => x.f.mom24));
      const ztr = zScores(raw.map((x) => x.f.trend));
      raw.forEach((x, j) => {
        // Oversold = negative momentum/trend, so the score flips the sign.
        const score = -(0.35 * z9[j]! + 0.4 * z24[j]! + 0.25 * ztr[j]!);
        feats.set(x.symbol, { ...x.f, score });
      });
    }
    const ranked = [...feats.keys()].sort((a, b) => feats.get(b)!.score - feats.get(a)!.score);

    const sellValue = (symbol: string, usd: number) => {
      const qty = state.positions.get(symbol)?.qty ?? 0n;
      const value = heldUsd(symbol);
      if (qty === 0n || value <= 0) return;
      const frac = Math.min(1, usd / value);
      const sellQty = frac >= 0.999 ? qty : (qty * BigInt(Math.floor(frac * 1e6))) / 1_000_000n;
      if (sellQty > 0n) {
        orders.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: SELL_SLIPPAGE_BPS });
      }
    };
    let cashUsd = Number(state.cash) / 1e6;
    const buyValue = (symbol: string, usd: number) => {
      const spend = Math.min(usd, cashUsd * 0.995, Number(state.weightRoom(symbol)) / 1e6);
      if (spend < MIN_TRADE_USD) return;
      const notional = BigInt(Math.floor(spend * 1e6));
      const impact = state.impactBps(symbol, notional);
      if (impact !== null && impact > MAX_IMPACT_BPS) return;
      orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: BUY_SLIPPAGE_BPS });
      cashUsd -= spend;
    };

    // Chandelier trailing stops, checked every bar.
    for (const symbol of [...entryBar.keys()]) {
      const f = feats.get(symbol);
      if (!f || heldUsd(symbol) <= 0) continue;
      const age = seq - (entryBar.get(symbol) ?? seq);
      const stop = (peakClose.get(symbol) ?? f.close) - TRAIL_MULT * 1.4 * f.vol * f.close;
      if (age >= 2 && f.close < stop) {
        sellValue(symbol, heldUsd(symbol));
        stopped.add(symbol);
      }
    }

    // Deferred buy side of the last rebalance: sell proceeds have landed.
    if (pendingTarget !== null && seq > lastRebalance) {
      const target = pendingTarget;
      pendingTarget = null;
      for (const symbol of ranked) {
        if (stopped.has(symbol)) continue;
        const want = (target.get(symbol) ?? 0) - heldUsd(symbol) / equityUsd;
        if (want > BAND * 0.7) buyValue(symbol, want * equityUsd);
      }
      return orders.slice(0, state.hello.caps.max_orders_per_bar);
    }

    const due = seq >= FIRST_BAR && seq - lastRebalance >= REBALANCE_EVERY;
    if (due && ranked.length >= 3 && equityUsd > 0) {
      lastRebalance = seq;
      const med18 = median(raw.map((x) => x.f.mom18));
      const breadth = raw.filter((x) => x.f.mom9 > 0).length;
      let exposure = Math.max(0.12, Math.min(0.95, 0.55 + 14 * med18 + (breadth - 3.5) * 0.02));
      const drawdown = equityPeak > 0 ? 1 - equityUsd / equityPeak : 0;
      if (drawdown > 0.16) exposure = Math.min(exposure, 0.05);
      else if (drawdown > 0.1) exposure *= 0.5;

      const picks: string[] = [];
      for (const symbol of ranked) {
        if (picks.length >= HOLD_COUNT) break;
        if (stopped.has(symbol)) continue;
        if (heldUsd(symbol) <= 0 && seq < (cooldownUntil.get(symbol) ?? -1)) continue;
        picks.push(symbol);
      }
      const target = new Map<string, number>(ranked.map((s) => [s, 0]));
      if (picks.length > 0) {
        const rawW = picks.map((s) => Math.exp(feats.get(s)!.score / TEMP) / Math.sqrt(feats.get(s)!.vol));
        const total = rawW.reduce((a, b) => a + b, 0);
        picks.forEach((s, j) => target.set(s, Math.min(WEIGHT_CAP, (exposure * rawW[j]!) / total)));
        let excess = exposure - picks.reduce((a, s) => a + target.get(s)!, 0);
        for (const s of picks) {
          const add = Math.min(WEIGHT_CAP - target.get(s)!, Math.max(excess, 0) / picks.length);
          target.set(s, target.get(s)! + add);
          excess -= add;
        }
      }

      let soldAny = false;
      for (const symbol of ranked) {
        if (stopped.has(symbol)) continue;
        const cur = heldUsd(symbol) / equityUsd;
        if (cur - (target.get(symbol) ?? 0) > BAND && heldUsd(symbol) > 0) {
          sellValue(symbol, (cur - (target.get(symbol) ?? 0)) * equityUsd);
          soldAny = true;
        }
      }
      for (const symbol of picks) {
        const cur = heldUsd(symbol) / equityUsd;
        if ((target.get(symbol) ?? 0) - cur > BAND) {
          buyValue(symbol, ((target.get(symbol) ?? 0) - cur) * equityUsd);
        }
      }
      // If sells were sent but buys could not be fully funded from cash on
      // hand, finish the buy side next bar with the landed proceeds.
      const stillShort = picks.some(
        (s) => (target.get(s) ?? 0) - heldUsd(s) / equityUsd > BAND,
      );
      if (soldAny && stillShort) pendingTarget = target;
    }

    // Minimum-trade safeguard: in a flat tape, probe late so the entry
    // clears the 8-trade guardrail (aiming for 10 fills to be safe).
    if (orders.length === 0 && seq >= 48 && seq - lastProbe >= 6 && filledTrades < 10 && ranked.length > 0) {
      lastProbe = seq;
      const held = ranked.filter((s) => heldUsd(s) > 200);
      if (held.length > 0) {
        const weakest = held[held.length - 1]!;
        sellValue(weakest, heldUsd(weakest) * 0.25);
      } else {
        buyValue(ranked[0]!, Math.min(300, cashUsd * 0.5));
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
