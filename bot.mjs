// Northstar Momentum — live paper-trading bot for predicted.gg.
// Strategy (MPPM gamma=10 rewards steady days and punishes one big red day):
// diversified basket of 10 liquid US names, staged intraday entries with a
// momentum confirmation, hard intraday loss guards, and a full flatten before
// every close so no overnight gap can hurt a daily split. Long only, no
// explicit margin leverage beyond a 100-130% gross target on confirmed days.
//
// Env: CT_API_KEY (agent key, never committed), COMMIT8 (submitted commit
// prefix used in every race order tag), STATE_FILE, LOG_FILE, DRY_RUN=1.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

const API = process.env.CT_API_URL || "https://api.predicted.gg";
const KEY = process.env.CT_API_KEY;
const COMMIT8 = process.env.COMMIT8;
const DRY = process.env.DRY_RUN === "1";
const STATE_FILE = process.env.STATE_FILE || "./bot-state.json";
const LOG_FILE = process.env.LOG_FILE || "./bot-log.jsonl";
const UNIVERSE = ["SPY", "QQQ", "AAPL", "MSFT", "NVDA", "AMZN", "META", "GOOGL", "AVGO", "JPM"];
const TRANCHES = [
  { at: "10:00", gross: 0.55, confirm: false },
  { at: "11:30", gross: 0.9, confirm: true },
  { at: "13:30", gross: 1.2, confirm: true },
];

if (!KEY) throw new Error("CT_API_KEY is required");
if (!/^[0-9a-f]{8}$/.test(COMMIT8 || "")) throw new Error("COMMIT8 must be 8 hex chars");

function log(event, data = {}) {
  const line = JSON.stringify({ ts: new Date().toISOString(), event, ...data });
  appendFileSync(LOG_FILE, line + "\n");
  console.log(line);
}

function loadState() {
  if (existsSync(STATE_FILE)) return JSON.parse(readFileSync(STATE_FILE, "utf8"));
  return { seq: 0, day: null, dayOpenEquity: null, peakEquity: null, halted: false, tranchesDone: [] };
}
function saveState(s) {
  writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));
}

async function api(path, init = {}) {
  const res = await fetch(API + path, {
    ...init,
    headers: { accept: "application/json", "content-type": "application/json", authorization: `Bearer ${KEY}`, ...(init.headers || {}) },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Eastern wall-clock parts for the NYSE session schedule.
function etParts(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23", weekday: "short",
  }).formatToParts(now);
  const get = (t) => parts.find((p) => p.type === t).value;
  return {
    day: `${get("year")}-${get("month")}-${get("day")}`,
    hhmm: `${get("hour")}:${get("minute")}`,
    weekday: get("weekday"),
  };
}

// External 5-minute closes (Yahoo chart API, no key). Returns null on any
// failure so the bot falls back to scheduled-blind mode instead of stopping.
async function closes(symbol) {
  try {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?interval=5m&range=1d`;
    const res = await fetch(url, { headers: { "user-agent": "Mozilla/5.0" } });
    if (!res.ok) return null;
    const json = await res.json();
    const raw = json?.chart?.result?.[0]?.indicators?.quote?.[0]?.close || [];
    const clean = raw.filter((c) => typeof c === "number" && c > 0);
    return clean.length >= 7 ? clean : null;
  } catch {
    return null;
  }
}

// Momentum confirmation: SPY and QQQ both at/above their 30-minute mean.
// Blind fallback (no feed): confirm, the equity guard still protects the day.
async function momentumOk() {
  const [spy, qqq] = await Promise.all([closes("SPY"), closes("QQQ")]);
  if (!spy || !qqq) { log("momentum_blind_fallback"); return true; }
  const ok = (arr) => {
    const tail = arr.slice(-6);
    const mean = tail.reduce((a, b) => a + b, 0) / tail.length;
    return arr[arr.length - 1] >= mean;
  };
  const result = ok(spy) && ok(qqq);
  log("momentum_check", { result });
  return result;
}

async function account() {
  const a = await api("/v1/account");
  return { equity: Number(a.equity), cash: Number(a.cash) };
}

async function positions() {
  const p = await api("/v1/positions");
  const list = Array.isArray(p) ? p : p.positions || [];
  return list
    .map((x) => ({ symbol: x.symbol, qty: Number(x.qty), value: Math.abs(Number(x.market_value ?? x.value ?? 0)) }))
    .filter((x) => x.qty !== 0);
}

// One tagged race order. client_order_id doubles as the idempotency key, so a
// network retry reuses the same id and can never double-fill.
async function order(state, body) {
  state.seq += 1;
  const clientOrderId = `mf1.${COMMIT8}.${state.seq}`;
  saveState(state);
  const payload = { asset_class: "stock", type: "market", time_in_force: "day", client_order_id: clientOrderId, ...body };
  if (DRY) { log("dry_order", payload); return { dry: true }; }
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const accepted = await api("/v1/orders", { method: "POST", body: JSON.stringify(payload) });
      log("order_accepted", { client_order_id: clientOrderId, symbol: body.symbol, side: body.side, order_id: accepted?.order?.id });
      return accepted;
    } catch (err) {
      log("order_error", { client_order_id: clientOrderId, symbol: body.symbol, attempt, error: String(err.message).slice(0, 200) });
      if (/order_refused|422|400/.test(String(err.message))) return null; // refused: never retry
      await sleep(2000 * (attempt + 1));
    }
  }
  return null;
}

// Buy up to the target gross, split evenly across the basket. Each opening
// order stays far below the venue 25%-of-equity size cap.
async function enterToGross(state, targetGross) {
  const { equity } = await account();
  const held = await positions();
  const heldValue = held.reduce((a, p) => a + p.value, 0);
  const budget = equity * targetGross - heldValue;
  if (budget <= equity * 0.01) { log("enter_skip", { targetGross, heldValue }); return; }
  const perName = budget / UNIVERSE.length;
  for (const symbol of UNIVERSE) {
    await order(state, { symbol, side: "buy", notional: perName.toFixed(2) });
    await sleep(350);
  }
  log("entered", { targetGross, budget: Math.round(budget) });
}

// Sell a fraction (or all) of every open position by exact held quantity.
async function reducePositions(state, fraction) {
  const held = await positions();
  for (const p of held) {
    const qty = Math.abs(p.qty) * fraction;
    if (qty <= 0) continue;
    await order(state, { symbol: p.symbol, side: p.qty > 0 ? "sell" : "buy", qty: qty.toFixed(6) });
    await sleep(350);
  }
  log("reduced", { fraction, names: held.length });
}

async function tick(state) {
  const et = etParts();
  if (["Sat", "Sun"].includes(et.weekday)) return;
  if (state.day !== et.day) {
    const { equity } = await account();
    state.day = et.day;
    state.dayOpenEquity = equity;
    state.peakEquity = equity;
    state.halted = false;
    state.tranchesDone = [];
    saveState(state);
    log("session_open", { day: et.day, equity });
  }
  if (et.hhmm < "09:30" || et.hhmm >= "16:00") return;

  const { equity } = await account();
  state.peakEquity = Math.max(state.peakEquity, equity);
  const fromPeak = equity / state.peakEquity - 1;
  const fromOpen = equity / state.dayOpenEquity - 1;
  saveState(state);

  // Flatten window first: never carry overnight.
  if (et.hhmm >= "15:45") {
    if (!state.tranchesDone.includes("flatten")) {
      state.tranchesDone.push("flatten");
      saveState(state);
      await reducePositions(state, 1);
      log("flattened", { equity, fromOpen });
    }
    return;
  }
  if (state.halted) return;

  // Loss guards cut the left tail that MPPM gamma=10 punishes hardest.
  if (fromPeak <= -0.015) {
    state.halted = true;
    saveState(state);
    await reducePositions(state, 1);
    log("guard_flatten", { equity, fromPeak });
    return;
  }
  if (fromPeak <= -0.01 && !state.tranchesDone.includes("guard_half")) {
    state.tranchesDone.push("guard_half");
    saveState(state);
    await reducePositions(state, 0.5);
    log("guard_half", { equity, fromPeak });
    return;
  }

  for (const tranche of TRANCHES) {
    if (et.hhmm >= tranche.at && !state.tranchesDone.includes(tranche.at)) {
      state.tranchesDone.push(tranche.at);
      saveState(state);
      if (tranche.confirm && (fromOpen < -0.003 || !(await momentumOk()))) {
        log("tranche_held", { at: tranche.at, fromOpen });
        continue;
      }
      await enterToGross(state, tranche.gross);
    }
  }
}

const state = loadState();
if (process.env.ONCE === "1") {
  const { equity } = await account();
  const held = await positions();
  log("once_check", { equity, positions: held.length, dry: DRY, et: etParts() });
  if (DRY) await enterToGross(state, TRANCHES[0].gross); // dry orders only, nothing sent
} else {
  log("bot_start", { dry: DRY, universe: UNIVERSE });
  for (;;) {
    try { await tick(state); } catch (err) { log("tick_error", { error: String(err.message).slice(0, 200) }); }
    await sleep(60_000);
  }
}
