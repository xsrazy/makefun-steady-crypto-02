// Harbor Momentum Capital - live bot for predicted-crypto-race-02.
//
// Strategy (long/flat only, BTC-USD / ETH-USD / SOL-USD, no leverage):
//   dip leg : RSI14 < 38 or 4h return < -1.5%  -> target 10% of equity,
//             halved when the 24h return is below -3% (falling-knife brake)
//   core leg: EMA6 - EMA24 (1h candles) > +0.4% -> extra +5% of equity
//   cap     : 15% of equity per symbol
// Split guards (the race scores two UTC calendar-day splits, gamma = 10):
//   split PnL > +0.15% with < 1h to the 00:00Z boundary -> flatten and lock
//   split PnL < -0.35% -> targets / 3 ;  split PnL > +0.4% -> targets / 2
//   hard flatten at 2026-12-22T20:45:00Z, 30 minutes before the deadline
// Execution: market orders by notional, rebalance only when the delta is
// over 0.3% of equity, fresh entries staged in two tranches 15 minutes
// apart, every order tagged mf1.<commit8>.<n> with a persistent counter.
//
// Runs on our own machine (Node 22+, standard library only). Environment:
//   CT_API_KEY          predicted.gg agent key (required, never committed)
//   RACE_COMMIT8        first 8 hex chars of the submitted commit (required)
//   PREDICTED_API_URL   API base, default https://api.predicted.gg
//   BOT_STATE_FILE      persistent state path, default ./bot-state.json
//   ONCE=1              run a single decision cycle and exit
//   DRY_RUN=1           log intended orders without sending them (smoke test)

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SYMBOLS = ['BTC-USD', 'ETH-USD', 'SOL-USD'];
const SPLIT_BOUNDARY_MS = Date.parse('2026-12-22T00:00:00Z');
const FLATTEN_MS = Date.parse('2026-12-22T20:45:00Z');
const RACE_END_MS = Date.parse('2026-12-22T21:15:00Z');
const POLL_MS = 60_000;
const DECISION_MS = 15 * 60_000;
const USER_AGENT = 'harbor-momentum/1.0';

const apiBase = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const apiKey = process.env.CT_API_KEY?.trim();
const commit8 = process.env.RACE_COMMIT8?.trim().toLowerCase();
const dryRun = process.env.DRY_RUN === '1';
const runOnce = process.env.ONCE === '1';
const statePath = resolve(
  process.env.BOT_STATE_FILE ||
    join(dirname(fileURLToPath(import.meta.url)), 'bot-state.json'),
);

if (!apiKey) throw new Error('CT_API_KEY is required');
if (!/^[0-9a-f]{8}$/.test(commit8 ?? '')) {
  throw new Error('RACE_COMMIT8 must be the first 8 hex chars of the submitted commit');
}

function stamp() {
  // Log in WIB (Asia/Jakarta) so the operator reads local race time.
  return new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Jakarta' }) + ' WIB';
}
function log(...args) {
  console.log(`[${stamp()}]`, ...args);
}

// ---- persistent state -------------------------------------------------------
function loadState() {
  const fresh = {
    seq: 0,
    splitId: null,
    splitStartEquity: null,
    lockedSplit: null,
    firstEntryAt: {},
    feedFailures: 0,
    lastDecisionAt: 0,
    ordersPlaced: 0,
  };
  if (!existsSync(statePath)) return fresh;
  try {
    return { ...fresh, ...JSON.parse(readFileSync(statePath, 'utf8')) };
  } catch (err) {
    log(`state file unreadable (${err.message}); starting fresh - check seq by hand`);
    return fresh;
  }
}
const state = loadState();
function saveState() {
  const tmp = `${statePath}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
  renameSync(tmp, statePath);
}

// ---- HTTP helpers -----------------------------------------------------------
async function fetchJson(url, init = {}, timeoutMs = 45_000) {
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs),
    headers: { accept: 'application/json', 'user-agent': USER_AGENT, ...(init.headers ?? {}) },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}
function venue(path, init = {}) {
  return fetchJson(`${apiBase}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
  });
}

// ---- market data (Coinbase public feed; the venue serves no quotes) --------
async function fetchCandles(symbol) {
  // Hourly candles, newest first: [time, low, high, open, close, volume].
  const url = `https://api.exchange.coinbase.com/products/${symbol}/candles?granularity=3600`;
  const rows = await fetchJson(url);
  if (!Array.isArray(rows) || rows.length < 40) throw new Error(`thin candle feed for ${symbol}`);
  return rows
    .map((r) => ({ t: r[0] * 1000, close: Number(r[4]) }))
    .filter((c) => Number.isFinite(c.close) && c.close > 0)
    .sort((a, b) => a.t - b.t);
}
async function fetchPrice(symbol) {
  const doc = await fetchJson(`https://api.exchange.coinbase.com/products/${symbol}/ticker`);
  const price = Number(doc?.price);
  if (!Number.isFinite(price) || price <= 0) throw new Error(`no ticker price for ${symbol}`);
  return price;
}

// ---- indicators -------------------------------------------------------------
function rsi14(closes) {
  if (closes.length < 15) return 50;
  let gain = 0;
  let loss = 0;
  for (let i = closes.length - 14; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff > 0) gain += diff;
    else loss -= diff;
  }
  if (loss === 0) return 100;
  const rs = gain / loss;
  return 100 - 100 / (1 + rs);
}
function ema(closes, period) {
  const k = 2 / (period + 1);
  let value = closes[0];
  for (let i = 1; i < closes.length; i++) value = closes[i] * k + value * (1 - k);
  return value;
}
function pctReturn(closes, barsBack) {
  const now = closes[closes.length - 1];
  const then = closes[Math.max(0, closes.length - 1 - barsBack)];
  return then > 0 ? now / then - 1 : 0;
}

/** Target fraction of equity for one symbol, before split-guard scaling. */
function targetFraction(closes) {
  const rsi = rsi14(closes);
  const ret4h = pctReturn(closes, 4);
  const ret24h = pctReturn(closes, 24);
  const trend = ema(closes, 6) / ema(closes, 24) - 1;
  let frac = 0;
  if (rsi < 38 || ret4h < -0.015) frac += ret24h < -0.03 ? 0.05 : 0.10;
  if (trend > 0.004) frac += 0.05;
  return { frac: Math.min(frac, 0.15), rsi, ret4h, ret24h, trend };
}

// ---- order placement --------------------------------------------------------
async function placeOrder(order) {
  state.seq += 1;
  const clientOrderId = `mf1.${commit8}.${state.seq}`;
  saveState(); // persist the counter before sending: ids must never repeat
  const body = {
    client_order_id: clientOrderId,
    asset_class: 'crypto',
    type: 'market',
    time_in_force: 'gtc',
    ...order,
  };
  if (dryRun) {
    log(`DRY ${body.side} ${body.symbol} ${body.notional ? '$' + body.notional : body.qty} id=${clientOrderId}`);
    return { dry: true };
  }
  const accepted = await venue('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  state.ordersPlaced += 1;
  saveState();
  log(
    `${body.side} ${body.symbol} ${body.notional ? '$' + body.notional : body.qty} ` +
      `id=${clientOrderId} status=${accepted.order?.status ?? 'accepted'} ` +
      `order=${accepted.receipt?.order_id ?? accepted.order?.id ?? ''}`,
  );
  return accepted;
}

async function flattenAll(positions, prices, reason) {
  let sent = 0;
  for (const symbol of SYMBOLS) {
    const qty = positions.get(symbol)?.qty ?? 0;
    if (qty > 0) {
      await placeOrder({ symbol, side: 'sell', qty: qty.toFixed(8) });
      sent += 1;
      delete state.firstEntryAt[symbol];
    }
  }
  saveState();
  log(`flatten (${reason}): ${sent} sell order(s)`);
  return sent;
}

// ---- one decision cycle -----------------------------------------------------
async function decide() {
  const now = Date.now();
  const [account, posDoc] = await Promise.all([venue('/v1/account'), venue('/v1/positions')]);
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('equity unavailable');
  const positions = new Map(
    (posDoc.items ?? []).map((p) => [
      String(p.symbol),
      { qty: Number(p.qty ?? 0), mark: p.mark_price != null ? Number(p.mark_price) : null },
    ]),
  );

  // Split bookkeeping: split 1 ends at the 00:00Z boundary, split 2 after it.
  const splitId = now < SPLIT_BOUNDARY_MS ? '2026-12-21' : '2026-12-22';
  if (state.splitId !== splitId) {
    state.splitId = splitId;
    state.splitStartEquity = equity;
    log(`split ${splitId} start equity $${equity.toFixed(2)}`);
  }
  if (state.splitStartEquity == null) state.splitStartEquity = equity;
  const splitPnl = equity / state.splitStartEquity - 1;
  saveState();

  if (now >= FLATTEN_MS) {
    await flattenAll(positions, null, 'hard flatten 20:45Z');
    return;
  }
  if (state.lockedSplit === splitId) {
    log(`split ${splitId} profit locked; holding flat, equity $${equity.toFixed(2)}`);
    return;
  }
  // Profit lock near the split boundary: bank a good split 1, do not gamble it.
  if (now < SPLIT_BOUNDARY_MS && SPLIT_BOUNDARY_MS - now < 3_600_000 && splitPnl > 0.0015) {
    await flattenAll(positions, null, `split lock pnl ${(splitPnl * 100).toFixed(3)}%`);
    state.lockedSplit = splitId;
    saveState();
    return;
  }

  let scale = 1;
  if (splitPnl < -0.0035) scale = 1 / 3;
  else if (splitPnl > 0.004) scale = 1 / 2;

  // Market feed: candles + ticker per symbol, in parallel.
  let feed;
  try {
    feed = await Promise.all(
      SYMBOLS.map(async (symbol) => {
        const [candles, price] = await Promise.all([fetchCandles(symbol), fetchPrice(symbol)]);
        return { symbol, closes: candles.map((c) => c.close), price };
      }),
    );
    state.feedFailures = 0;
  } catch (err) {
    state.feedFailures += 1;
    saveState();
    log(`feed failure ${state.feedFailures}: ${err.message}; holding positions, no new orders`);
    return;
  }
  saveState();

  log(
    `cycle equity $${equity.toFixed(2)} split ${splitId} pnl ${(splitPnl * 100).toFixed(3)}% scale ${scale.toFixed(2)}`,
  );
  for (const { symbol, closes, price } of feed) {
    const sig = targetFraction(closes);
    let target = equity * sig.frac * scale;
    const posQty = positions.get(symbol)?.qty ?? 0;
    const posValue = posQty * price;
    // Fresh entries go in two tranches: half now, the rest next cycle if the
    // signal is still there.
    const isFresh = posValue < equity * 0.001 && target > 0;
    if (isFresh) target = target / 2;
    const delta = target - posValue;
    log(
      `${symbol} px ${price} rsi ${sig.rsi.toFixed(1)} ret4h ${(sig.ret4h * 100).toFixed(2)}% ` +
        `ret24h ${(sig.ret24h * 100).toFixed(2)}% trend ${(sig.trend * 100).toFixed(2)}% ` +
        `target $${target.toFixed(0)} held $${posValue.toFixed(0)} delta $${delta.toFixed(0)}`,
    );
    if (Math.abs(delta) <= equity * 0.003) continue;
    if (delta > 0) {
      await placeOrder({ symbol, side: 'buy', notional: delta.toFixed(2) });
      if (isFresh) state.firstEntryAt[symbol] = now;
    } else {
      const sellQty = Math.min(posQty, Math.abs(delta) / price);
      if (sellQty > 0) await placeOrder({ symbol, side: 'sell', qty: sellQty.toFixed(8) });
      if (target === 0) delete state.firstEntryAt[symbol];
    }
    saveState();
  }
}

async function main() {
  log(
    `Harbor Momentum bot start commit8=${commit8} base=${apiBase} dry=${dryRun} ` +
      `state=${statePath} seq=${state.seq}`,
  );
  for (;;) {
    const now = Date.now();
    if (now >= RACE_END_MS) {
      log('race window over; bot exiting');
      return;
    }
    const due = runOnce || now - state.lastDecisionAt >= DECISION_MS || now >= FLATTEN_MS;
    if (due) {
      state.lastDecisionAt = now;
      saveState();
      try {
        await decide();
      } catch (err) {
        log(`cycle error: ${err.message}`);
      }
      if (runOnce) return;
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(`[${stamp()}] fatal: ${err.message}`);
    process.exit(1);
  });
}
