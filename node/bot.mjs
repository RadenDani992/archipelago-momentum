// Archipelago Momentum — live US equities bot for predicted-stocks-race-01.
//
// One NYSE session, flattened before the close so the whole result lands in a
// single daily split (where MPPM gamma=10 ranks by that split's return):
//   1. Observe 30 minutes; score QQQ/SMH by return since open + VWAP distance.
//   2. Core leveraged pair in the score's direction (TQQQ/SQQQ, SOXL/SOXS),
//      entered in three tranches while the signal persists; weak = half size.
//   3. Up tape only: top-3 relative-strength leaders sleeve. Down tape moves
//      that weight into the inverse cores instead of shorting single names.
//   4. Risk: de-risk -1.2%, flatten -2.0%, trailing trim after +2% peak, one
//      trend-flip reversal max, hard flatten 15:35-15:58 ET.
// Orders are tagged mf1.<commit8>.<n> with a persisted counter; retries reuse
// the same client_order_id (venue idempotency), so restarts never double up.
//
// Env: CT_API_KEY, RACE_COMMIT8 (live); PREDICTED_API_URL optional.
// DRY_RUN=1 simulates fills from the feed, sends nothing.
// FORCE_ET_MINUTES=<n> pins the clock for dry-run phase tests.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const BASE = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const API_KEY = process.env.CT_API_KEY || '';
const COMMIT8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
const DRY = process.env.DRY_RUN === '1';
const STATE_PATH = process.env.BOT_STATE || resolve(process.cwd(), 'bot-state.json');
const SINGLES = ['NVDA', 'AMD', 'MU', 'AVGO', 'PLTR', 'TSLA', 'MSTR', 'COIN', 'APP', 'ARM', 'META', 'AMZN'];
const DECISION_ET = 600;   // 10:00 ET
const EXIT1_ET = 935;      // 15:35 ET
const EXIT2_ET = 950;      // 15:50 ET
const CLOSE_ET = 960;      // 16:00 ET

const log = (msg, extra = {}) => console.log(JSON.stringify({ t: new Date().toISOString(), msg, ...extra }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function etMinutes(now) {
  // No argument = bot clock (FORCE_ET_MINUTES pins it for dry-run tests).
  // With a Date = that instant in ET, used to stamp price-feed bars.
  if (!now && process.env.FORCE_ET_MINUTES) return Number(process.env.FORCE_ET_MINUTES);
  now = now || new Date();
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', hour12: false, hour: '2-digit', minute: '2-digit',
  }).formatToParts(now);
  const h = Number(parts.find((p) => p.type === 'hour').value) % 24;
  const m = Number(parts.find((p) => p.type === 'minute').value);
  return h * 60 + m;
}

function loadState() {
  if (existsSync(STATE_PATH)) {
    try { return JSON.parse(readFileSync(STATE_PATH, 'utf8')); } catch { /* fresh below */ }
  }
  return {
    seq: 0, startEquity: null, peakPnl: 0, decided: null, tranchesDone: 0,
    derisked: false, flattened: false, trailTrimmed: false, flipped: false,
    exit1Done: false, exit2Done: false, simPositions: {}, simCash: 100000,
  };
}
function saveState(s) { writeFileSync(STATE_PATH, JSON.stringify(s, null, 2)); }

async function api(path, init = {}) {
  const res = await fetch(BASE + path, {
    ...init,
    signal: AbortSignal.timeout(30000),
    headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${API_KEY}`, ...(init.headers || {}) },
  });
  const text = await res.text();
  let body; try { body = JSON.parse(text); } catch { body = { raw: text }; }
  if (!res.ok) { const e = new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`); e.status = res.status; throw e; }
  return body;
}

async function placeOrder(state, req) {
  state.seq += 1;
  const clientOrderId = `mf1.${COMMIT8}.${state.seq}`;
  saveState(state);
  const body = { client_order_id: clientOrderId, asset_class: 'stock', time_in_force: 'day', type: 'market', ...req };
  if (DRY) { log('dry order', { ...body }); return { order: { status: 'simulated' } }; }
  let lastErr;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
      log('order accepted', { id: clientOrderId, symbol: body.symbol, side: body.side, notional: body.notional, qty: body.qty, status: accepted.order?.status });
      return accepted;
    } catch (err) {
      lastErr = err;
      if (err.status && err.status < 500 && err.status !== 429) throw err;
      log('order retry', { id: clientOrderId, attempt, error: err.message });
      await sleep(3000 * (attempt + 1));
    }
  }
  throw lastErr;
}

async function accountAndPositions(state, prices) {
  if (DRY) {
    let mv = 0;
    const positions = Object.entries(state.simPositions)
      .filter(([, q]) => Math.abs(q) > 1e-9)
      .map(([symbol, qty]) => { mv += qty * (prices[symbol]?.last || 0); return { symbol, qty }; });
    return { equity: state.simCash + mv, positions };
  }
  const [acct, pos] = await Promise.all([api('/v1/account'), api('/v1/positions')]);
  const positions = (pos.items || [])
    .map((p) => ({ symbol: String(p.symbol), qty: Number(p.qty) }))
    .filter((p) => Math.abs(p.qty) > 1e-9);
  return { equity: Number(acct.equity), positions };
}

export async function fetchBars(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1m&range=1d&includePrePost=true`;
  const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`price feed HTTP ${res.status} for ${symbol}`);
  const r = (await res.json()).chart.result[0];
  const q = r.indicators.quote[0];
  const bars = [];
  for (let i = 0; i < r.timestamp.length; i++) {
    if (q.close[i] == null) continue;
    bars.push({ et: etMinutes(new Date(r.timestamp[i] * 1000)), open: q.open[i], close: q.close[i], volume: q.volume[i] || 0 });
  }
  return { prevClose: r.meta.chartPreviousClose, bars };
}

export function sessionStats(feed) {
  const reg = feed.bars.filter((b) => b.et >= 570 && b.et < 960);
  const last = feed.bars.length ? feed.bars[feed.bars.length - 1].close : null;
  if (!reg.length) return { last, open: null, vwap: null, score: 0, sinceOpen: 0 };
  const open = reg[0].open;
  const tv = reg.reduce((a, b) => a + b.volume, 0);
  const vwap = tv > 0 ? reg.reduce((a, b) => a + b.close * b.volume, 0) / tv : last;
  const sinceOpen = last / open - 1;
  return { last, open, vwap, sinceOpen, score: sinceOpen + 0.5 * (last / vwap - 1) };
}

async function snapshot() {
  const out = {};
  await Promise.all(['QQQ', 'SMH', 'SPY', 'TQQQ', 'SQQQ', 'SOXL', 'SOXS', ...SINGLES].map(async (s) => {
    try { out[s] = sessionStats(await fetchBars(s)); }
    catch (err) { log('price feed miss', { symbol: s, error: err.message }); out[s] = { last: null, score: 0, sinceOpen: 0 }; }
  }));
  return out;
}

export function decide(prices) {
  const q = prices.QQQ, s = prices.SMH;
  const weak = Math.abs(q.score) < 0.0008 && Math.abs(s.score) < 0.0015;
  const scale = weak ? 0.55 : 1;
  const targets = {};
  if (q.score >= 0) {
    targets.TQQQ = 0.66 * scale;
    targets[s.score >= 0 ? 'SOXL' : 'SOXS'] = 0.44 * scale;
    const leaders = SINGLES
      .filter((sym) => prices[sym]?.last && prices[sym].sinceOpen > q.sinceOpen)
      .sort((a, b) => prices[b].sinceOpen - prices[a].sinceOpen)
      .slice(0, 3);
    for (const sym of leaders) targets[sym] = 0.15 * scale;
  } else {
    targets.SQQQ = 0.80 * scale;
    targets[s.score >= 0 ? 'SOXL' : 'SOXS'] = 0.55 * scale;
  }
  return { targets, weak, qScore: q.score, sScore: s.score };
}

async function buyNotional(state, symbol, notional, prices) {
  if (notional < 200) return;
  await placeOrder(state, { symbol, side: 'buy', notional: notional.toFixed(2) });
  if (DRY && prices[symbol]?.last) {
    state.simPositions[symbol] = (state.simPositions[symbol] || 0) + notional / prices[symbol].last;
    state.simCash -= notional;
    saveState(state);
  }
}

async function sellFraction(state, positions, frac, prices, split = 1) {
  for (const p of positions) {
    if (p.qty <= 0) continue;
    const total = p.qty * frac;
    for (let i = 0; i < split; i++) {
      const qty = total / split;
      try {
        await placeOrder(state, { symbol: p.symbol, side: 'sell', qty: qty.toFixed(9) });
      } catch (err) {
        log('sell failed, continuing', { symbol: p.symbol, error: err.message });
        continue;
      }
      if (DRY) {
        state.simPositions[p.symbol] -= qty;
        state.simCash += qty * (prices[p.symbol]?.last || 0);
        saveState(state);
      }
      await sleep(400);
    }
  }
}

async function tick(state) {
  const et = etMinutes();
  const prices = await snapshot();
  const { equity, positions } = await accountAndPositions(state, prices);
  if (state.startEquity == null) { state.startEquity = equity; saveState(state); }
  const pnl = equity / state.startEquity - 1;
  state.peakPnl = Math.max(state.peakPnl, pnl);
  saveState(state);
  log('tick', {
    et, equity: Math.round(equity), pnlPct: +(pnl * 100).toFixed(3),
    qScore: +prices.QQQ.score.toFixed(5), sScore: +prices.SMH.score.toFixed(5),
    positions: positions.map((p) => `${p.symbol}:${p.qty.toFixed(3)}`),
  });
  if (et >= CLOSE_ET || state.flattened) return;

  if (et >= EXIT2_ET && positions.length) {
    await sellFraction(state, positions, 1, prices, 2);
    state.exit2Done = true; state.flattened = true; saveState(state);
    log('flattened at exit2');
    return;
  }
  if (et >= EXIT1_ET && !state.exit1Done && positions.length) {
    await sellFraction(state, positions, 0.5, prices, 1);
    state.exit1Done = true; saveState(state);
    return;
  }
  if (et >= EXIT1_ET) return;

  if (positions.length && pnl <= -0.02) {
    await sellFraction(state, positions, 1, prices, 2);
    state.flattened = true; saveState(state);
    log('hard stop flatten', { pnlPct: pnl * 100 });
    return;
  }
  if (positions.length && pnl <= -0.012 && !state.derisked) {
    await sellFraction(state, positions, 0.6, prices, 1);
    state.derisked = true; saveState(state);
    log('de-risk trim', { pnlPct: pnl * 100 });
    return;
  }
  if (positions.length && !state.trailTrimmed &&
      ((state.peakPnl >= 0.02 && pnl <= state.peakPnl - 0.007) || state.peakPnl >= 0.035)) {
    await sellFraction(state, positions, 0.5, prices, 1);
    state.trailTrimmed = true; saveState(state);
    log('trailing trim', { peakPct: state.peakPnl * 100, pnlPct: pnl * 100 });
    return;
  }

  if (et < DECISION_ET) return;
  if (!state.decided) {
    state.decided = decide(prices);
    saveState(state);
    log('decision', state.decided);
  }
  const trancheAt = [DECISION_ET, DECISION_ET + 15, DECISION_ET + 30];
  const trancheFrac = [0.4, 0.3, 0.3];
  if (state.tranchesDone < 3 && et >= trancheAt[state.tranchesDone]) {
    const now = decide(prices);
    const coreFlip = (state.decided.qScore >= 0) !== (now.qScore >= 0) && Math.abs(now.qScore) > 0.0035;
    if (coreFlip && state.tranchesDone > 0) {
      log('adds paused: core signal flipped', { qScore: now.qScore });
    } else {
      const frac = trancheFrac[state.tranchesDone];
      for (const [symbol, weight] of Object.entries(state.decided.targets)) {
        // Dry-run prices for leveraged ETFs are not in the snapshot; fetch on demand.
        if (DRY && !prices[symbol]?.last) {
          try { prices[symbol] = sessionStats(await fetchBars(symbol)); } catch { prices[symbol] = { last: 50 }; }
        }
        try {
          await buyNotional(state, symbol, equity * weight * frac, prices);
        } catch (err) {
          log('buy failed, continuing tranche', { symbol, error: err.message });
        }
        await sleep(400);
      }
      state.tranchesDone += 1;
      saveState(state);
      log('tranche done', { tranchesDone: state.tranchesDone });
    }
    return;
  }

  if (state.tranchesDone >= 1 && !state.flipped && et >= 690 && et < 810 && positions.length && pnl < 0) {
    const now = decide(prices);
    const flipped = (state.decided.qScore >= 0) !== (now.qScore >= 0) && Math.abs(now.qScore) > 0.0035;
    if (flipped) {
      log('trend flip: flatten and reverse core', { qScore: now.qScore });
      await sellFraction(state, positions, 1, prices, 1);
      await buyNotional(state, now.qScore >= 0 ? 'TQQQ' : 'SQQQ', equity * 0.55, prices);
      await buyNotional(state, now.sScore >= 0 ? 'SOXL' : 'SOXS', equity * 0.35, prices);
      state.flipped = true;
      state.decided = now;
      saveState(state);
    }
  }
}

async function main() {
  if (!DRY && !API_KEY) throw new Error('CT_API_KEY is required');
  if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error('RACE_COMMIT8 must be 8 hex chars of the submitted commit');
  const state = loadState();
  log('bot start', { dry: DRY, commit8: COMMIT8, seq: state.seq, et: etMinutes() });
  for (;;) {
    try { await tick(state); }
    catch (err) { log('tick error', { error: err.message }); }
    if (process.env.ONCE === '1') break;
    if (etMinutes() >= CLOSE_ET + 5) { log('session over, exiting'); break; }
    await sleep(60_000);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
