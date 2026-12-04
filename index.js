import { recoverCandleHistory, createCandleHistoryStore } from './candle-history.js';
import { createSessionRepair, isSessionRejection, brokerCodeOf } from './session-guard.js';
import { createSessionStatus, tokenExpired, isTotpFailure, msUntilNextTotpStep, sessionAlert } from './broker-session.js';
import identity from "./instrument-identity.cjs";
import {requireService} from './service-auth.js';
import {createDirectory,matchesDirectory,partitionDirectory,repairPair} from './cash-directory.js';
import { createRequire } from "node:module";
const marketCalendar = createRequire(import.meta.url)("./market-engine.cjs");
// AtlasTrade Live Price Server
// Maintains Angel One WebSocket 24/7, serves live prices via REST API
// Deploy on Render.com free tier

import { symbolsForTick, EXCHANGE_BY_TYPE, rememberPair, subscriptionGroups, cashKey, validPair } from "./token-book.js";
import { persistence } from "./subscription-persistence.js";
import express from "express";
import cors from "cors";
import fetch from "node-fetch";
import WebSocket from "ws";
import { angelFeedTimeMs, exchangeTimeMs, storeQuote, servableQuotes, staleSymbols } from "./price-book.js";
import { createGapWatch, openedAtIst } from "./gap-watch.js";
import { evaluate as evaluateHealth, emptyState as healthState } from "./health-monitor.js";
import { formatUpdate, dueUpdate, sendTelegram, findChats, summarizeHoldings, holdingsLines, formatHoldingsReport, summarizeOptions, formatOptionsReport, detailedReports, sendReportBatch, isIndiaTradingDay, INDIA_SESSION_KINDS } from "./telegram.js";
import { parseSnapPacket, parseRestQuote, storeTick, buildChain, windowTokens, bookKey, EXCHANGE_TYPE, resolveContract, foExchange, quoteView, candleRequest, parseCandles } from "./options.js";

const cashDirectory = createDirectory(fetch);
const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3001;
const AO_API_KEY    = process.env.AO_API_KEY    || "";
const AO_CLIENT_ID  = process.env.AO_CLIENT_ID  || "";
const AO_PASSWORD   = process.env.AO_PASSWORD   || "";
const AO_TOTP_KEY   = process.env.AO_TOTP_KEY   || ""; // TOTP secret (base32) for auto-login

// ─── In-memory price store ────────────────────────────────────────────────────
const prices = {};       // { "RELIANCE": { ltp, open, high, low, close, volume, ts } }
let aoToken = null;
let aoFeedToken = null;
let wsConn = null;
let wsFeedToken = null; // feed token the open socket was made with
const sessionStatus = createSessionStatus();
let wsHeartbeatTimer = null;
let wsReconnectTimer = null;
let subscribedTokens = new Set();
let lastLoginAt = 0;
let lastTickAt = 0;
let lastWsOpenAt = 0;
let wsFailureCount = 0;
let loginInProgress = false;
let snapshotInFlight = null;
const pendingSnapshotPairs = new Map();

// ─── TOTP generation (RFC 6238) ──────────────────────────────────────────────
function base32Decode(str) {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0, value = 0;
  const output = [];
  for (const c of str.replace(/=+$/, "").toUpperCase()) {
    value = (value << 5) | chars.indexOf(c);
    bits += 5;
    if (bits >= 8) { output.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return Buffer.from(output);
}

async function generateTOTP(secret) {
  const key = base32Decode(secret);
  const counter = Math.floor(Date.now() / 1000 / 30);
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const { createHmac } = await import("crypto");
  const hmac = createHmac("sha1", key).update(buf).digest();
  const offset = hmac[19] & 0xf;
  const code = ((hmac[offset] & 0x7f) << 24 | hmac[offset+1] << 16 | hmac[offset+2] << 8 | hmac[offset+3]) % 1000000;
  return String(code).padStart(6, "0");
}

// ─── Angel One Login ─────────────────────────────────────────────────────────
async function loginAngelOne() {
  if (loginInProgress) return false;
  sessionStatus.loginAttempt();
  if (!AO_API_KEY || !AO_CLIENT_ID || !AO_PASSWORD) {
    console.log("Angel One credentials not configured");
    sessionStatus.loginFailed("credentials not configured");
    return false;
  }
  loginInProgress = true;
  try {
    // A TOTP rejected at a 30-second boundary is retried once with the next step's code.
    for (let attempt = 0; attempt < 2; attempt++) {
      let data;
      try {
        const totp = AO_TOTP_KEY ? await generateTOTP(AO_TOTP_KEY) : "";
        const res = await fetch("https://apiconnect.angelone.in/rest/auth/angelbroking/user/v1/loginByPassword", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Accept": "application/json",
            "X-UserType": "USER",
            "X-SourceID": "WEB",
            "X-ClientLocalIP": "127.0.0.1",
            "X-ClientPublicIP": "127.0.0.1",
            "X-MACAddress": "00:00:00:00:00:00",
            "X-PrivateKey": AO_API_KEY,
          },
          body: JSON.stringify({ clientcode: AO_CLIENT_ID, password: AO_PASSWORD, totp }),
          signal: AbortSignal.timeout(15000),
        });
        data = await res.json().catch(() => ({ message: `login HTTP ${res.status}` }));
      } catch (err) {
        // Network trouble: one more try a few seconds later.
        console.error("Login error:", err.message);
        if (attempt === 0) { await new Promise(r => setTimeout(r, 5000)); continue; }
        sessionStatus.loginFailed(`network: ${err.message}`);
        return false;
      }
      if (data?.status && data.data?.jwtToken) {
        aoToken = data.data.jwtToken;
        aoFeedToken = data.data.feedToken;
        lastLoginAt = Date.now();
        sessionStatus.loginOk();
        console.log(`Angel One login OK at ${new Date().toISOString()}`);
        return true;
      }
      const code = brokerCodeOf(data);
      console.warn(`Angel One login failed${code ? ` (${code})` : ""}:`, data?.message);
      if (attempt === 0 && AO_TOTP_KEY && isTotpFailure(data?.message, code)) {
        await new Promise(r => setTimeout(r, msUntilNextTotpStep()));
        continue;
      }
      sessionStatus.loginFailed(`${code ? code + " " : ""}${data?.message || "login refused"}`);
      return false;
    }
    sessionStatus.loginFailed("TOTP rejected twice");
    return false;
  } finally {
    loginInProgress = false;
  }
}

// ─── Angel One WebSocket ─────────────────────────────────────────────────────
function connectWebSocket() {
  if (!aoToken || !aoFeedToken) return;
  if (wsConn && (wsConn.readyState === WebSocket.OPEN || wsConn.readyState === WebSocket.CONNECTING)) return;

  const wsUrl = `wss://smartapisocket.angelone.in/smart-stream?clientCode=${AO_CLIENT_ID}&feedToken=${aoFeedToken}&apiKey=${AO_API_KEY}`;
  const socket = new WebSocket(wsUrl);
  wsConn = socket;
  wsFeedToken = aoFeedToken;

  // Events from a socket that has been replaced (after a re-login) must not touch the new one.
  socket.on("open", () => {
    if (wsConn !== socket) return;
    console.log("Angel One WebSocket connected");
    wsFailureCount = 0;
    lastWsOpenAt = Date.now();
    clearTimeout(wsReconnectTimer);
    wsReconnectTimer = null;
    clearInterval(wsHeartbeatTimer);
    wsHeartbeatTimer = setInterval(() => {
      if (wsConn?.readyState === WebSocket.OPEN) wsConn.send("ping");
    }, 25000);
    // Re-subscribe all tracked tokens
    if (subscribedTokens.size > 0) {
      resubscribeAll();
    }
    resubscribeOptions();
  });

  socket.on("message", (data) => {
    if (wsConn !== socket) return;
    try {
      // Angel One sends binary for live ticks
      if (Buffer.isBuffer(data)) {
        handleOptionPacket(data);
        parseBinaryTick(data);
      } else {
        const msg = JSON.parse(data.toString());
        if (msg.type === "error") console.warn("WS error:", msg);
      }
    } catch (_) {}
  });

  socket.on("close", (code) => {
    if (wsConn !== socket) return;
    clearInterval(wsHeartbeatTimer);
    wsHeartbeatTimer = null;
    wsConn = null;
    wsFailureCount += 1;
    console.log(`WebSocket closed (${code}), recovery attempt ${wsFailureCount}`);
    clearTimeout(wsReconnectTimer);
    wsReconnectTimer = setTimeout(async () => {
      wsReconnectTimer = null;
      // Repeated closes usually mean the JWT/feed token is no longer valid.
      // Force a fresh login instead of reconnecting forever with stale tokens.
      // Repeated closes usually mean the feed token is no longer valid: re-login through
      // the shared, backed-off repair, then reconnect with whatever token is current.
      if (wsFailureCount >= 3) await repairBrokerSession(`websocket closed ${wsFailureCount} times`);
      connectWebSocket();
    }, Math.min(30000, 3000 * wsFailureCount));
  });

  socket.on("error", (err) => {
    console.warn("WebSocket error:", err.message);
  });
}

function parseBinaryTick(buf) {
  // Angel One SmartAPI binary tick format
  try {
    const subscriptionMode = buf.readUInt8(0);
    if (subscriptionMode !== 1 && subscriptionMode !== 2 && subscriptionMode !== 3) return;
    const exchType = buf.readUInt8(1);
    // Futures and options tokens can equal cash-market tokens; they belong to the option book only.
    if (!EXCHANGE_BY_TYPE[exchType]) return;
    const token = buf.slice(2, 27).toString("utf8").replace(/\0/g, "").trim();
    if (buf.length < 51) return;
    const seqNum = buf.readBigInt64LE(27);
    const exchTs = buf.readBigInt64LE(35);
    const ltp = Number(buf.readBigInt64LE(43)) / 100;
    const hasQuoteFields = buf.length >= 123;
    const ltq = hasQuoteFields ? Number(buf.readBigInt64LE(51)) : 0;
    const avgPrice = hasQuoteFields ? Number(buf.readBigInt64LE(59)) / 100 : 0;
    const volume = hasQuoteFields ? Number(buf.readBigInt64LE(67)) : 0;
    const totalBuy = hasQuoteFields ? buf.readDoubleLE(75) : 0;
    const totalSell = hasQuoteFields ? buf.readDoubleLE(83) : 0;
    const open = hasQuoteFields ? Number(buf.readBigInt64LE(91)) / 100 : 0;
    const high = hasQuoteFields ? Number(buf.readBigInt64LE(99)) / 100 : 0;
    const low = hasQuoteFields ? Number(buf.readBigInt64LE(107)) / 100 : 0;
    const close = hasQuoteFields ? Number(buf.readBigInt64LE(115)) / 100 : 0;

    const symbols = symbolsForTick(tokenAliases, tokenToSymbol, symbolToToken, token, EXCHANGE_BY_TYPE[exchType]);
    const exchangeTime = Number(exchTs);
    const sane = [ltp, open, high, low, close].every(value => Number.isFinite(value) && value >= 0)
      && ltp > 0 && ltp < 1_000_000
      && (!close || (ltp / close > 0.1 && ltp / close < 10));
    if (symbols.size && sane) {
      // ts stays 0 when the packet has no valid exchange time; it is never stamped
      // with the server clock, so old pre-open data cannot pass as a live quote.
      const normalizedExchangeTime = exchangeTimeMs(exchangeTime);
      symbols.forEach(sym => {
        if (storeQuote(prices, sym, { instrumentId:identity.quoteId({symbol:sym,exchange:EXCHANGE_BY_TYPE[exchType]}), ltp, open, high, low, close, volume, avgPrice, ts: normalizedExchangeTime })) gapWatch.observe(sym, normalizedExchangeTime);
      });
      if (normalizedExchangeTime) lastTickAt = Math.max(lastTickAt, normalizedExchangeTime);
    }
  } catch (_) {}
}

// Per-instrument silence detection (see gap-watch.js): a symbol quiet for much longer than its own usual rhythm is re-priced from the REST snapshot.
const gapWatch = createGapWatch();
const tokenToSymbol = new Map(); // token → symbol
const tokenAliases = new Map();  // token → all saved symbols/aliases using that token
const symbolToToken = new Map(); // symbol → { token, exchange }
let subscriptionPersistenceStatus = 'starting';
const subscriptionRestoreRejected=new Set();
const subscriptionPersistence = persistence({ fetch,site: process.env.ZENITH_SITE_URL || 'https://atlastrade-portfolio.vercel.app',token:process.env.LIVE_SERVICE_TOKEN || '',
 onRestore: async pairs => {
  const directory=await cashDirectory();
  const verified=pairs.map(pair=>repairPair(directory,pair)).filter(Boolean);
  subscriptionRestoreRejected.clear();
  const restored=new Set(verified.map(p=>p.symbol));
  pairs.filter(p=>!restored.has(p.symbol)).forEach(p=>subscriptionRestoreRejected.add(p.symbol));
  subscribe(verified, false); primeSnapshots(verified).catch(()=>{});
  const corrected=verified.filter(pair=>pairs.some(old=>old.symbol===pair.symbol&&String(old.token)!==String(pair.token)));
  if(corrected.length)subscriptionPersistence.queue(corrected);
 },
 onStatus: status => {subscriptionPersistenceStatus=status;}
});


function subscribe(symbolTokenPairs, persist = true) {
  // symbolTokenPairs: [{ symbol, token, exchange }]
  symbolTokenPairs.forEach(pair => {
    if (rememberPair(tokenAliases, tokenToSymbol, symbolToToken, pair)) {
      subscribedTokens.add(cashKey(pair.exchange, pair.token));gapWatch.register(pair.symbol);subscriptionRestoreRejected.delete(pair.symbol);
    }
  });
  if (persist) subscriptionPersistence.queue(symbolTokenPairs);
  if (wsConn?.readyState === WebSocket.OPEN) {
    resubscribeAll();
  }
}

function quoteHeaders() {
  return {
    "Content-Type": "application/json",
    "Accept": "application/json",
    "Authorization": `Bearer ${aoToken}`,
    "X-UserType": "USER",
    "X-SourceID": "WEB",
    "X-ClientLocalIP": "127.0.0.1",
    "X-ClientPublicIP": "127.0.0.1",
    "X-MACAddress": "00:00:00:00:00:00",
    "X-PrivateKey": AO_API_KEY,
  };
}

// One shared repair for every REST caller: a rejected token forces one fresh login,
// at most once a minute, however many requests fail together.
const repairSession = createSessionRepair({ relogin: () => ensureLoggedIn(true), log: message => console.warn(message), nextAllowedAt: () => sessionStatus.nextLoginAllowedAt() });
function repairBrokerSession(reason) {
  sessionStatus.rejected(reason);
  return repairSession(reason).then(ok => { if (ok) sessionStatus.repaired(); return ok; });
}
async function readAngel(response) {
  const text = await response.text().catch(() => '');
  let json = null; try { json = JSON.parse(text); } catch (_) {}
  return { ok: response.ok, status: response.status, json, text };
}

function angelTimestamp(value) {
  return exchangeTimeMs(angelFeedTimeMs(value));
}

async function primeSnapshots(pairs = []) {
  if (!aoToken || !pairs.length) return 0;
  pairs.forEach(pair => pendingSnapshotPairs.set(`${String(pair.exchange || "NSE").toUpperCase()}:${pair.token}`, pair));
  if (snapshotInFlight) return snapshotInFlight;
  snapshotInFlight = (async () => {
    let totalCount = 0;
    while (pendingSnapshotPairs.size) {
      const currentPairs = [...pendingSnapshotPairs.values()];
      pendingSnapshotPairs.clear();
      const byExchange = new Map();
      for (const pair of currentPairs) {
        const exchange = String(pair.exchange || "NSE").toUpperCase();
        if (!byExchange.has(exchange)) byExchange.set(exchange, []);
        byExchange.get(exchange).push(String(pair.token));
      }
      let count = 0;
      for (const [exchange, tokens] of byExchange) {
        const unique = [...new Set(tokens)];
        for (let offset = 0; offset < unique.length; offset += 50) {
          const chunk = unique.slice(offset, offset + 50);
          const response = await fetch("https://apiconnect.angelone.in/rest/secure/angelbroking/market/v1/quote/", {
            method: "POST",
            headers: quoteHeaders(),
            body: JSON.stringify({ mode: "FULL", exchangeTokens: { [exchange]: chunk } }),
          }).catch(error => {
            console.warn(`Angel snapshot ${exchange} request failed:`, error.message);
            return null;
          });
          if (!response) continue;
          const answer = await readAngel(response);
          if (isSessionRejection(answer)) {
            console.warn(`Angel snapshot ${exchange} rejected the session (HTTP ${answer.status})`);
            repairBrokerSession(`snapshot HTTP ${answer.status}`);
            continue;
          }
          if (!answer.ok) {
            console.warn(`Angel snapshot ${exchange} HTTP ${answer.status}`);
            continue;
          }
          const payload = answer.json;
          const rows = Array.isArray(payload?.data?.fetched) ? payload.data.fetched : [];
          for (const row of rows) {
            const token = String(row.symbolToken || row.symboltoken || "");
            const symbols = symbolsForTick(tokenAliases, tokenToSymbol, symbolToToken, token, exchange === "BSE" || exchange === "NSE" ? exchange : undefined);
            const ltp = Number(row.ltp || 0);
            const close = Number(row.close || row.prevClose || 0);
            if (!symbols.size || !Number.isFinite(ltp) || ltp <= 0 || ltp >= 1_000_000) continue;
            if (close > 0 && (ltp / close <= 0.1 || ltp / close >= 10)) continue;
            const normalizedTs = angelTimestamp(row.exchFeedTime || row.exchangeTime);
            const normalized = {
              ltp,
              open: Number(row.open || ltp),
              high: Number(row.high || ltp),
              low: Number(row.low || ltp),
              close: close || ltp,
              volume: Number(row.tradeVolume || row.volume || 0),
              avgPrice: Number(row.avgPrice || row.averagePrice || 0),
              ts: normalizedTs,
            };
            symbols.forEach(symbol => { gapWatch.checked(symbol); if (storeQuote(prices, symbol, {...normalized,instrumentId:identity.quoteId({symbol,exchange})})) { count += 1; gapWatch.observe(symbol, normalized.ts); } });
          }
        }
      }
      totalCount += count;
      console.log(`Snapshot primed ${count}/${currentPairs.length} symbols`);
    }
    return totalCount;
  })().catch(error => {
    console.warn("Angel snapshot prime failed:", error.message);
    return 0;
  }).finally(() => { snapshotInFlight = null; });
  return snapshotInFlight;
}

function resubscribeAll() {
  if (!wsConn || wsConn.readyState !== WebSocket.OPEN) return;
  const tokenList = subscriptionGroups(symbolToToken);
  if (tokenList.length) {
    wsConn.send(JSON.stringify({correlationID:"atlas",action:1,params:{mode:3,tokenList}}));
    console.log(`Subscribed ${tokenList.reduce((sum,group)=>sum+group.tokens.length,0)} cash instruments across ${tokenList.length} exchanges`);
  }
}

// ─── Option chain feed ───────────────────────────────────────────────────────
// Option contracts are streamed only while someone is looking at a chain: the strikes around the spot, capped so the
// shared 1000-token socket limit is never threatened. Quotes live in their own book, keyed by segment and token.
const SITE_URL = process.env.ZENITH_SITE_URL || "https://atlastrade-portfolio.vercel.app";
const MAX_OPTION_TOKENS = 360;
const OPTION_IDLE_MS = 10 * 60 * 1000;
const optionBook = new Map();
const optionSubs = new Map(); // bookKey -> { exchange, exchangeType, token, lastUsed }
const optionStats = { packets: 0, lastPacketAt: 0, lastSample: null, restPrimed: 0, lastError: "" };
let optionMeta = { at: 0, data: null, loading: null };

function handleOptionPacket(buf) {
  try {
    const tick = parseSnapPacket(buf);
    if (!tick || !optionSubs.has(bookKey(tick.exchangeType, tick.token))) return;
    if (storeTick(optionBook, tick)) {
      optionStats.packets += 1;
      optionStats.lastPacketAt = Date.now();
      if (optionStats.packets % 200 === 1) optionStats.lastSample = { token: tick.token, exchangeType: tick.exchangeType, mode: tick.mode, ltp: tick.ltp, oi: tick.oi ?? null, oiChangePct: tick.oiChangePct ?? null, bids: tick.bids?.length ?? null, ts: tick.ts };
    }
  } catch (_) {}
}

function sendOptionSubscription(action, entries) {
  if (!wsConn || wsConn.readyState !== WebSocket.OPEN || !entries.length) return;
  const byType = new Map();
  entries.forEach(e => { if (!byType.has(e.exchangeType)) byType.set(e.exchangeType, []); byType.get(e.exchangeType).push(e.token); });
  const tokenList = [...byType].map(([exchangeType, tokens]) => ({ exchangeType, tokens }));
  wsConn.send(JSON.stringify({ correlationID: "options", action, params: { mode: 3, tokenList } }));
}

function resubscribeOptions() {
  sendOptionSubscription(1, [...optionSubs.values()]);
}

function trackOptionTokens(list) {
  const now = Date.now();
  const fresh = [];
  for (const item of list) {
    const key = bookKey(item.exchangeType, item.token);
    const held = optionSubs.get(key);
    if (held) { held.lastUsed = now; continue; }
    const entry = { exchange: item.exchange, exchangeType: item.exchangeType, token: String(item.token), lastUsed: now };
    optionSubs.set(key, entry);
    fresh.push(entry);
  }
  // Release anything idle, then the least recently used if the cap is still exceeded.
  const drop = [];
  for (const [key, entry] of optionSubs) if (now - entry.lastUsed > OPTION_IDLE_MS) drop.push([key, entry]);
  if (optionSubs.size - drop.length > MAX_OPTION_TOKENS) {
    const rest = [...optionSubs].filter(([key]) => !drop.some(([k]) => k === key)).sort((a, b) => a[1].lastUsed - b[1].lastUsed);
    drop.push(...rest.slice(0, optionSubs.size - drop.length - MAX_OPTION_TOKENS));
  }
  drop.forEach(([key]) => { optionSubs.delete(key); optionBook.delete(key); });
  sendOptionSubscription(0, drop.map(([, entry]) => entry));
  sendOptionSubscription(1, fresh);
  return fresh;
}

// One REST snapshot for tokens that have no quote yet, so the chain fills at once instead of waiting for ticks.
async function primeOptionTokens(list) {
  if (!aoToken) return 0;
  const missing = list.filter(item => !optionBook.has(bookKey(item.exchangeType, item.token)));
  const byExchange = new Map();
  missing.forEach(item => { if (!byExchange.has(item.exchange)) byExchange.set(item.exchange, []); byExchange.get(item.exchange).push(String(item.token)); });
  let stored = 0;
  for (const [exchange, tokens] of byExchange) {
    for (let offset = 0; offset < tokens.length; offset += 50) {
      await angelRestGate(offset > 0 ? 1100 : 450);
      const response = await fetch("https://apiconnect.angelone.in/rest/secure/angelbroking/market/v1/quote/", {
        method: "POST", headers: quoteHeaders(),
        body: JSON.stringify({ mode: "FULL", exchangeTokens: { [exchange]: tokens.slice(offset, offset + 50) } }),
      }).catch(error => { optionStats.lastError = error.message; return null; });
      if (!response) continue;
      const answer = await readAngel(response);
      if (isSessionRejection(answer)) { optionStats.lastError = `snapshot ${exchange} session rejected`; repairBrokerSession(`option snapshot HTTP ${answer.status}`); continue; }
      if (!answer.ok) { optionStats.lastError = `snapshot ${exchange} HTTP ${answer.status}`; continue; }
      const payload = answer.json || {};
      for (const row of Array.isArray(payload?.data?.fetched) ? payload.data.fetched : []) {
        const tick = parseRestQuote(row, EXCHANGE_TYPE[exchange]);
        if (tick && storeTick(optionBook, tick)) stored += 1;
      }
    }
  }
  optionStats.restPrimed += stored;
  return stored;
}

async function loadOptionMeta() {
  const fresh = optionMeta.data && Date.now() - optionMeta.at < 6 * 60 * 60 * 1000;
  if (fresh) return optionMeta.data;
  if (optionMeta.loading) return optionMeta.loading;
  optionMeta.loading = (async () => {
    // The live contract list downloads Angel's 36 MB instrument file and is sometimes slow or refused; the copy shipped with
    // the site is the fallback, so a bad moment there never takes the option chain down.
    let lastError = null;
    for (const [path, ms] of [["/api/instruments?source=options", 30000], ["/data/option-contracts.json", 15000]]) {
      try {
        const res = await fetch(`${SITE_URL}${path}`, { signal: AbortSignal.timeout(ms) });
        if (!res.ok) throw new Error(`contract directory HTTP ${res.status}`);
        const data = await res.json();
        if (!data?.underlyings) throw new Error("contract directory looks empty");
        optionMeta = { at: Date.now() - (data.stale || data.snapshot ? 5 * 60 * 60 * 1000 : 0), data, loading: null };
        return data;
      } catch (error) { lastError = error; }
    }
    throw lastError || new Error("contract directory unavailable");
  })().catch(error => { optionMeta.loading = null; if (optionMeta.data) return optionMeta.data; throw error; });
  return optionMeta.loading;
}

// ─── Auto-login and keep-alive ────────────────────────────────────────────────
let ensureLoginPromise = null;
// Resolves true when a usable session is held afterwards. Every caller waits for the same
// login, including requests arriving during startup.
function ensureLoggedIn(force = false) {
  if (ensureLoginPromise) return ensureLoginPromise;
  if (!force && !tokenExpired({ hasToken: !!aoToken, lastLoginAt, now: Date.now() })) return Promise.resolve(true);
  // After failed logins, wait out the back-off instead of hammering Angel's login.
  if (Date.now() < sessionStatus.nextLoginAllowedAt()) return Promise.resolve(false);
  ensureLoginPromise = (async () => {
    const ok = await loginAngelOne();
    if (ok) {
      // A socket opened with the previous feed token is replaced, not left to die later.
      if (wsConn && wsFeedToken !== aoFeedToken) {
        const old = wsConn; wsConn = null; clearInterval(wsHeartbeatTimer); wsHeartbeatTimer = null;
        try { old.terminate(); } catch (_) {}
      }
      connectWebSocket();
      const tracked = [...symbolToToken.entries()].map(([symbol, value]) => ({ symbol, ...value }));
      if (tracked.length) primeSnapshots(tracked).catch(() => {});
    }
    return ok;
  })().finally(() => { ensureLoginPromise = null; });
  return ensureLoginPromise;
}

// Login on startup. The check runs every minute: it costs nothing while the token is
// valid, and replaces it within about two minutes of Angel's midnight (IST) expiry.
ensureLoggedIn();
setInterval(() => ensureLoggedIn(), 60 * 1000);

// The age check above cannot see a token Angel has already revoked. Ask Angel
// directly every 10 minutes with a cheap profile call and repair a rejected session,
// so quotes and charts recover even when nobody opens a chart.
async function probeBrokerSession() {
  if (!aoToken || ensureLoginPromise) return;
  // Every 10 minutes while healthy, every 2 minutes while the session is in doubt.
  const due = sessionStatus.healthy() ? 10 * 60 * 1000 : 2 * 60 * 1000;
  if (Date.now() - sessionStatus.raw.lastProbeAt < due) return;
  sessionStatus.probeTried();
  try {
    const response = await fetch("https://apiconnect.angelone.in/rest/secure/angelbroking/user/v1/getProfile", { headers: quoteHeaders(), signal: AbortSignal.timeout(10000) });
    const answer = await readAngel(response);
    if (isSessionRejection(answer)) {
      sessionStatus.probe(false);
      await repairBrokerSession(`profile probe ${brokerCodeOf(answer.json) || "HTTP " + answer.status}`);
    } else if (answer.ok && answer.json?.status === true) sessionStatus.probe(true);
  } catch (_) { /* network trouble is not a session failure */ }
}
setInterval(probeBrokerSession, 60 * 1000);

function isNseMarketOpen(now = new Date()) {return marketCalendar.isMarketOpen("NSE",now);}
function isOptionsMarketOpen(now = new Date()) {return marketCalendar.isMarketOpen("NFO",now);}


// A connected socket that has stopped producing ticks is not healthy. Recover
// proactively during market hours instead of waiting for a close event.
setInterval(async () => {
  if (!isNseMarketOpen()) return;
  const tickAge = lastTickAt ? Date.now() - lastTickAt : Infinity;
  if (wsConn?.readyState === WebSocket.OPEN && tickAge <= 120000) return;
  console.warn(`Feed watchdog recovery (tick age ${Math.round(tickAge / 1000)}s)`);
  const old = wsConn; wsConn = null; clearInterval(wsHeartbeatTimer); wsHeartbeatTimer = null;
  try { old?.terminate(); } catch (_) {}
  // A silent feed may be a dead session or just a dead socket. Re-login through the shared
  // repair (at most once a minute, backed off after failures) and reconnect either way.
  await repairBrokerSession(`feed silent ${Math.round(tickAge / 1000)}s`);
  connectWebSocket();
}, 30000);

// Quotes that stopped updating (a frozen socket token, or a pre-open replay) are re-read from the REST snapshot once a minute,
// so a wrong price cannot sit in the book for hours. Rate-limited by the shared REST gate inside primeSnapshots.
setInterval(() => {
  if (!aoToken) return;
  const open = isNseMarketOpen();
  // Stale by the old rule (no verified time, outside hours, older than 5 minutes) OR gapped by the instrument's own rhythm.
  const symbols = [...new Set([...staleSymbols(prices, { marketOpen: open, limit: open ? 100 : 40 }), ...gapWatch.gapped(Date.now(), open, openedAtIst()).slice(0, 80)])];
  const pairs = symbols.map(symbol => { const info = symbolToToken.get(symbol); return info ? { symbol, token: info.token, exchange: info.exchange } : null; }).filter(Boolean);
  if (pairs.length) primeSnapshots(pairs).catch(() => {});
}, 30000);

// Self-ping every 14 minutes to prevent Render free tier spin-down
const SELF_URL = process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`;
setInterval(() => {
  fetch(`${SELF_URL}/health`).catch(() => {});
}, 14 * 60 * 1000);

// ─── REST API ────────────────────────────────────────────────────────────────

// Health check
app.get("/health", (req, res) => {
  const marketOpen = isNseMarketOpen();
  const lastTickAgeMs = lastTickAt ? Math.max(0, Date.now() - lastTickAt) : null;
  res.json({
    status: "ok",
    connected: wsConn?.readyState === WebSocket.OPEN,
    feedHealthy: wsConn?.readyState === WebSocket.OPEN && (!marketOpen || (lastTickAgeMs !== null && lastTickAgeMs <= 120000)),
    loggedIn: !!aoToken,
    sessionHealthy: !!aoToken && sessionStatus.healthy(),
    session: sessionStatus.snapshot(),
    trackedSymbols: symbolToToken.size,
    subscriptionPersistence: {status:subscriptionPersistenceStatus,pending:subscriptionPersistence.pending(),rejectedMappings:subscriptionRestoreRejected.size},
    trackedTokens: tokenToSymbol.size,
    priceCount: Object.keys(prices).length,
    gaps: gapWatch.stats(Date.now(), marketOpen, openedAtIst()),
    marketOpen,
    lastTickAt: lastTickAt ? new Date(lastTickAt).toISOString() : null,
    lastTickAgeMs,
    lastWsOpenAt: lastWsOpenAt ? new Date(lastWsOpenAt).toISOString() : null,
    lastLoginAt: lastLoginAt ? new Date(lastLoginAt).toISOString() : null,
  });
});

// Get live prices for symbols
app.get("/prices", (req, res) => {
  res.set("Cache-Control", "no-store, max-age=0");
  const syms = (req.query.symbols || "").split(",").map(s => s.trim()).filter(Boolean);
  // ?debug=1 returns everything held, including quotes withheld as unverified or stale.
  if (req.query.debug === "1") {
    if (!syms.length) return res.json(prices);
    const all = {};
    syms.forEach(s => { if (prices[s]) all[s] = prices[s]; });
    return res.json(all);
  }
  // Withheld quotes make the website fall back to its verified backup source.
  res.json(servableQuotes(prices, syms.length ? syms : null, {now:Date.now(),marketOpen:isNseMarketOpen()}));
});

// Subscribe symbols to live feed
app.post("/subscribe", requireService, async (req, res) => {
  const { symbols } = req.body; // [{ symbol, token, exchange }]
  if (!Array.isArray(symbols) || !symbols.length) return res.status(400).json({ error: "symbols array required" });
  if (symbols.length > 700 || symbols.some(pair => !validPair(pair))) return res.status(400).json({error:"Invalid or oversized cash subscription"});
  let directory;
  try { directory=await cashDirectory(); }
  catch { return res.status(503).json({error:"Instrument directory unavailable; subscriptions unchanged"}); }
  const {accepted,rejected}=partitionDirectory(directory,symbols);
  if(!accepted.length)return res.status(400).json({error:"No verified symbol, exchange and token mappings"});
  const additions=accepted.filter(pair=>!symbolToToken.has(pair.symbol)).length;
  if(symbolToToken.size+additions>700)return res.status(429).json({error:"Cash subscription capacity reached"});
  try {
    await ensureLoggedIn();
    subscribe(accepted);
    primeSnapshots(accepted).catch(() => {});
    res.json({ ok: true, rejected:rejected.map(p=>p.symbol), subscribed: accepted.length, total: symbolToToken.size, tokens: tokenToSymbol.size, connected: wsConn?.readyState === WebSocket.OPEN });
  } catch { return res.status(503).json({error:'Broker connection temporarily unavailable'}); }
});

// Fetch live NSE quote (fallback when WebSocket not available)
app.get("/nse-quote", async (req, res) => {
  const { symbols } = req.query;
  if (!symbols) return res.status(400).json({ error: "symbols required" });
  try {
    const r = await fetch(`https://atlastrade-portfolio.vercel.app/api/nse-quote?symbols=${encodeURIComponent(symbols)}`);
    const data = await r.json();
    res.json(data);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// Option chain: contract directory (expiries per underlying), one chain, and a feed diagnostic.
app.get("/options/meta", async (req, res) => {
  res.set("Cache-Control", "public, max-age=300");
  try {
    const meta = await loadOptionMeta();
    res.json({
      asOf: meta.asOf,
      underlyings: Object.values(meta.underlyings).map(u => ({
        name: u.name, label: u.label, lotSize: u.lotSize,
        expiries: u.expiries.map(e => ({ date: e.date, monthly: e.monthly })),
      })),
    });
  } catch (error) { res.status(502).json({ error: error.message }); }
});

app.get("/options/chain", async (req, res) => {
  res.set("Cache-Control", "no-store, max-age=0");
  try {
    const meta = await loadOptionMeta();
    const underlying = String(req.query.underlying || "NIFTY").toUpperCase();
    const u = meta.underlyings?.[underlying];
    if (!u) return res.status(404).json({ error: `unknown underlying ${underlying}` });
    const expiry = String(req.query.expiry || u.expiries[0]?.date || "");
    const width = Math.min(60, Math.max(5, Number(req.query.width) || 20));
    await ensureLoggedIn();
    // The window depends on the spot, so the spot comes first when there is no quote for it yet.
    const spotItem = { exchange: u.spot.exchange, exchangeType: EXCHANGE_TYPE[u.spot.exchange] || 1, token: u.spot.token };
    if (!optionBook.has(bookKey(spotItem.exchangeType, spotItem.token))) { trackOptionTokens([spotItem]); await primeOptionTokens([spotItem]); }
    const spot = optionBook.get(bookKey(spotItem.exchangeType, spotItem.token))?.ltp || null;
    const wanted = windowTokens({ meta: u, expiry, spot, width });
    trackOptionTokens(wanted);
    const missing = wanted.filter(item => {const tick=optionBook.get(bookKey(item.exchangeType,item.token));return !tick?.ts || (isOptionsMarketOpen() && Date.now()-tick.ts>30000);});
    if (missing.length) await primeOptionTokens(missing);
    const chain = buildChain({ meta: u, expiry, book: optionBook, width, marketOpen: isOptionsMarketOpen() });
    if (!chain) return res.status(404).json({ error: `no ${underlying} expiry ${expiry}` });
    chain.feed = { connected: wsConn?.readyState === WebSocket.OPEN, marketOpen: isOptionsMarketOpen(), streamedTokens: optionSubs.size };
    res.json(chain);
  } catch (error) { res.status(502).json({ error: error.message }); }
});

// Live prices for the user's own option positions, in any expiry. items = "NIFTY|2026-11-03|22700|CE,BANKNIFTY|..."
app.get("/options/quotes", async (req, res) => {
  res.set("Cache-Control", "no-store, max-age=0");
  try {
    const meta = await loadOptionMeta();
    const items = String(req.query.items || "").split(",").map(x => x.trim()).filter(Boolean).slice(0, 60);
    if (!items.length) return res.json({ quotes: {} });
    await ensureLoggedIn();
    const wanted = [];
    const found = new Map();
    for (const key of items) {
      const [underlying, expiry, strike, type] = key.split("|");
      const contract = resolveContract(meta.underlyings, underlying, expiry, strike, type);
      if (contract) { found.set(key, contract); wanted.push(contract); }
    }
    trackOptionTokens(wanted);
    const missing = wanted.filter(item => {const tick=optionBook.get(bookKey(item.exchangeType,item.token));return !tick?.ts || (isOptionsMarketOpen() && Date.now()-tick.ts>30000);});
    if (missing.length) await primeOptionTokens(missing);
    const quotes = {};
    for (const [key, contract] of found) {
      const view = quoteView(optionBook.get(bookKey(contract.exchangeType, contract.token)));
      quotes[key] = view ? { ...view, instrumentId:identity.quoteId({symbol:contract.symbol,exchange:contract.exchange}), symbol: contract.symbol, lotSize: contract.lotSize } : { symbol: contract.symbol, lotSize: contract.lotSize, ltp: null };
    }
    res.json({ quotes, feed: { connected: wsConn?.readyState === WebSocket.OPEN, marketOpen: isNseMarketOpen() } });
  } catch (error) { res.status(502).json({ error: error.message }); }
});

// Angel refuses requests that come too fast ("exceeding access rate"). Calls that serve the option screens share one queue
// with a minimum gap, so a chart opening while a chain loads does not trip the limit.
let angelRestAt = 0;
async function angelRestGate(gap = 450) {
  const wait = Math.max(0, angelRestAt + gap - Date.now());
  angelRestAt = Date.now() + wait;
  if (wait) await new Promise(resolve => setTimeout(resolve, wait));
}

// Candle history for one option contract (any expiry), through the same Angel session as the quotes.
const optionCandleHistory = createCandleHistoryStore();
app.get("/options/candles", async (req, res) => {
  res.set("Cache-Control", "no-store, max-age=0");
  const token = String(req.query.token || "");
  const interval = String(req.query.interval || "ONE_DAY").toUpperCase();
  const exchange = String(req.query.exchange || "NFO").toUpperCase() === "BFO" ? "BFO" : "NFO";
  const body = candleRequest(token, interval, Date.now(), exchange);
  if (!body) return res.status(400).json({ error: "token and a supported interval are required" });
  const key = `${exchange}:${token}:${interval}`;
  const ttl = interval === "ONE_DAY" ? 5 * 60 * 1000 : 45 * 1000;
  try {
    const payload = await optionCandleHistory.load(key, ttl, async () => {
    await ensureLoggedIn();
    if (!aoToken) throw new Error("The broker session is not ready");
    // Angel limits how fast history can be requested and answers a burst with 403 or an access-rate message; a short pause
    // and a second try clears it.
    const candles = await recoverCandleHistory(body, async (requestBody, attempt) => {
      if (attempt > 0) await new Promise(resolve => setTimeout(resolve, 1200 * attempt));
      await angelRestGate();
      const response = await fetch("https://apiconnect.angelone.in/rest/secure/angelbroking/historical/v1/getCandleData", {
        method: "POST", headers: quoteHeaders(), body: JSON.stringify(requestBody), signal: AbortSignal.timeout(12000),
      });
      return readAngel(response);
    }, parseCandles, Date.now(), repairBrokerSession);
    return { token, interval, count: candles.length, candles };
    });
    res.json(payload);
  } catch (error) { res.status(error.code === "HISTORY_EMPTY" ? 404 : 502).json({ error: error.message, code: error.code === "HISTORY_EMPTY" ? "HISTORY_EMPTY" : "HISTORY_UPSTREAM" }); }
});

// Read-only cash history for Yahoo coverage gaps. Resolve the symbol against the
// broker directory, never accept an arbitrary token or change subscriptions.
const cashCandleHistory = createCandleHistoryStore();
app.get("/equities/candles", requireService, async (req, res) => {
  res.set("Cache-Control", "no-store");
  const symbol=String(req.query.symbol||"").trim().toUpperCase();
  const exchange=String(req.query.exchange||"NSE").toUpperCase();
  const interval=String(req.query.interval||"ONE_DAY").toUpperCase();
  if(!/^[A-Z0-9&_. -]{1,40}$/.test(symbol)||!['NSE','BSE'].includes(exchange)||!['FIVE_MINUTE','FIFTEEN_MINUTE','ONE_HOUR','ONE_DAY'].includes(interval))return res.status(400).json({error:'Invalid cash chart request'});
  try {
    const directory=await cashDirectory();
    const saved=symbolToToken.get(symbol);
    const pair=repairPair(directory,{symbol,exchange,token:saved?.exchange===exchange?saved.token:''});
    if(!pair)return res.status(404).json({error:'No unique verified cash instrument',code:'HISTORY_MAPPING'});
    const payload=await cashCandleHistory.load(`${exchange}:${pair.token}:${interval}`,interval==='ONE_DAY'?300000:45000,async()=>{
      const body={...candleRequest(pair.token,interval),exchange};
      if(!body.symboltoken)throw Error('Invalid cash history token');
      await ensureLoggedIn();if(!aoToken)throw Error('Broker history session unavailable');
      const candles=await recoverCandleHistory(body,async requestBody=>{
        await angelRestGate();
        const response=await fetch('https://apiconnect.angelone.in/rest/secure/angelbroking/historical/v1/getCandleData',{method:'POST',headers:quoteHeaders(),body:JSON.stringify(requestBody),signal:AbortSignal.timeout(6000)});
        return readAngel(response);
      },parseCandles,Date.now(),repairBrokerSession);
      return {symbol,exchange,interval,source:'angel-cash-history',count:candles.length,candles};
    });
    return res.json(payload);
  }catch(error){return res.status(error.code==='HISTORY_EMPTY'?404:502).json({error:'Cash chart history temporarily unavailable',code:error.code==='HISTORY_EMPTY'?'HISTORY_EMPTY':'HISTORY_UPSTREAM'});}
});

app.get("/options/debug", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({
    connected: wsConn?.readyState === WebSocket.OPEN, loggedIn: !!aoToken, marketOpen: isNseMarketOpen(),
    subscribed: optionSubs.size, bookSize: optionBook.size, ...optionStats,
    lastPacketAgeMs: optionStats.lastPacketAt ? Date.now() - optionStats.lastPacketAt : null,
    metaAgeMs: optionMeta.at ? Date.now() - optionMeta.at : null,
  });
});

// ─── Telegram daily updates ──────────────────────────────────────────────────
// A bot token (TELEGRAM_BOT_TOKEN) and the owner's chat id (TELEGRAM_CHAT_ID, or paired once through /telegram/pair) are
// needed. Messages go only to that one chat; nothing is read from or acted on from incoming messages.
const TELEGRAM_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
let telegramChatId = process.env.TELEGRAM_CHAT_ID || "";
const telegramSent = {};
let telegramLastSampleAt = 0;

async function marketSnapshot() {
  const out = { quotes: {}, chains: {} };
  try {
    const res = await fetch(`${SITE_URL}/api/indices?_=${Date.now()}`, { signal: AbortSignal.timeout(20000) });
    if (res.ok) out.quotes = (await res.json()).quotes || {};
  } catch (_) {}
  for (const name of ["NIFTY", "BANKNIFTY"]) {
    try {
      const res = await fetch(`http://localhost:${PORT}/options/chain?underlying=${name}&width=12`, { signal: AbortSignal.timeout(30000) });
      if (res.ok) out.chains[name] = await res.json();
    } catch (_) {}
  }
  return out;
}

// Your saved holdings, read from the site's own storage endpoint and kept for five minutes.
let holdingsCache = { at: 0, list: [], optionPositions: [], optionsAvailable:false, available:false };
async function savedPortfolio() {
  if (Date.now() - holdingsCache.at < 5 * 60 * 1000) return {...holdingsCache,stale:false};
  try {
    const res = await fetch(`${SITE_URL}/api/indices?route=holdings`, { headers: { Authorization: `Bearer ${process.env.LIVE_SERVICE_TOKEN || ""}` }, signal: AbortSignal.timeout(25000) });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const body = await res.json();
    if(!Array.isArray(body?.holdings))throw Error("Invalid portfolio feed");
    holdingsCache = { at: Date.now(), list: body.holdings, optionPositions:Array.isArray(body.optionPositions)?body.optionPositions:[], optionsAvailable:Array.isArray(body.optionPositions), available:true };
    return {...holdingsCache,stale:false};
  } catch (error) { console.warn("Portfolio unavailable for Telegram:", error.message);return {...holdingsCache,stale:true}; }
}

async function holdingsSummary(portfolio) {
  const holdings = portfolio.list;
  const symbols = [...new Set(holdings.map(h => String(h.symbol || "")).filter(s => s && !/-(MF|US|CX)$/i.test(s)))];
  const official = {};
  for (let i = 0; i < symbols.length; i += 150) {
    try {
      const res = await fetch(`${SITE_URL}/api/indices?route=official-close&symbols=${encodeURIComponent(symbols.slice(i, i + 150).join(","))}`, { signal: AbortSignal.timeout(20000) });
      if (res.ok) Object.assign(official, await res.json());
    } catch (_) {}
  }
  const live = servableQuotes(prices, symbols, {now:Date.now(),marketOpen:isNseMarketOpen()});
  return summarizeHoldings(holdings,symbol=>{
    const q=live[symbol],o=official[symbol];
    if(q&&q.ltp>0){const day=q.ts?new Date(q.ts+19800000).toISOString().slice(0,10):null;if(o?.date&&day&&o.date>day)return {ltp:o.close,prev:o.prevClose,asOf:o.date};const prev=o?.date&&day?(o.date===day?o.prevClose:o.date<day?o.close:q.close):q.close;return {ltp:q.ltp,prev,asOf:day||o?.date};}
    return o?.close>0?{ltp:o.close,prev:o.prevClose,asOf:o.date}:null;
  });
}
async function optionSummary(portfolio){
  const quotes={},today=new Date(Date.now()+19800000).toISOString().slice(0,10);
  const keys=[...new Set(summarizeOptions(portfolio.optionPositions,{},Date.now(),false).rows.filter(p=>!p.closed&&p.expiry>=today).map(p=>`${p.underlying}|${p.expiry}|${p.strike}|${p.type}`))];
  for(let i=0;i<keys.length;i+=60){try{const res=await fetch(`http://localhost:${PORT}/options/quotes?items=${encodeURIComponent(keys.slice(i,i+60).join(','))}`,{signal:AbortSignal.timeout(30000)});if(res.ok)Object.assign(quotes,(await res.json()).quotes||{});}catch(error){console.warn("Option summary quotes unavailable:",error.message);}}
  return summarizeOptions(portfolio.optionPositions,quotes,Date.now(),isOptionsMarketOpen());
}
const telegramPendingReports=new Map();
async function sendMarketUpdate(kind) {
  if (!TELEGRAM_TOKEN || !telegramChatId) throw new Error("Telegram is not set up yet");
  const key=kind==='sample'?`sample-${Date.now()}`:`${kind}-${new Date(Date.now()+19800000).toISOString().slice(0,10)}`;
  let pending=telegramPendingReports.get(key);
  if(!pending){
    const {quotes,chains}=await marketSnapshot(),portfolio=await savedPortfolio();
    const [holdings,options]=await Promise.all([holdingsSummary(portfolio),optionSummary(portfolio)]);
    const now=Date.now(),metadata={available:portfolio.available,stale:portfolio.stale};
    const market=formatUpdate(kind,quotes,chains,now,[])+(Object.keys(quotes).length?'':'\nMarket overview quotes unavailable.');
    pending={next:0,messages:detailedReports(market,formatHoldingsReport(holdings,now,metadata),formatOptionsReport(options,now,{...metadata,available:portfolio.available&&portfolio.optionsAvailable}),process.env.TELEGRAM_REPORT_MODE==='combined'?'combined':'separate')};
    telegramPendingReports.set(key,pending);
    if(telegramPendingReports.size>12)telegramPendingReports.delete(telegramPendingReports.keys().next().value);
  }
  await sendReportBatch(fetch,TELEGRAM_TOKEN,telegramChatId,pending);
}

// True when the market traded today (or when that cannot be told: a missed message is worse than an extra one).
async function indiaTradedToday() {
  let latestCandleMs = 0;
  try {
    const res = await fetch(`${SITE_URL}/api/historical?symbol=${encodeURIComponent("NIFTY 50")}&interval=FIVE_MINUTE&_=${Date.now()}`, { signal: AbortSignal.timeout(20000) });
    if (res.ok) { const c = (await res.json()).candles || []; latestCandleMs = c.length ? Date.parse(c[c.length - 1].time) : 0; }
    else return true;
  } catch (_) { return true; }
  return isIndiaTradingDay({ now: Date.now(), lastTickAt, latestCandleMs });
}

// Pairs the bot with the one chat that has messaged it. Refuses when several chats did, so a stranger cannot take over.
app.get("/telegram/pair", requireService, async (req, res) => {
  res.set("Cache-Control", "no-store");
  if (!TELEGRAM_TOKEN) return res.status(400).json({ error: "TELEGRAM_BOT_TOKEN is not set" });
  try {
    if (telegramChatId) return res.json({ paired: true, chatId: Number(telegramChatId) || telegramChatId, note: "already paired" });
    const chats = await findChats(fetch, TELEGRAM_TOKEN);
    if (chats.length === 0) return res.status(404).json({ paired: false, error: "No messages found. Open your bot in Telegram, press Start, send 'hi', then try again." });
    if (chats.length > 1) return res.status(409).json({ paired: false, error: `${chats.length} different chats have messaged the bot; set TELEGRAM_CHAT_ID instead.` });
    telegramChatId = String(chats[0].id);
    res.json({ paired: true, chatId: chats[0].id, name: chats[0].name });
  } catch (error) { res.status(502).json({ error: error.message }); }
});

// Sends a sample update to the paired chat now (at most one a minute).
app.get("/telegram/sample", requireService, async (req, res) => {
  res.set("Cache-Control", "no-store");
  if (Date.now() - telegramLastSampleAt < 60000) return res.status(429).json({ error: "A sample was just sent; wait a minute." });
  telegramLastSampleAt = Date.now();
  try { await sendMarketUpdate("sample"); res.json({ sent: true }); }
  catch (error) { res.status(502).json({ sent: false, error: error.message }); }
});

setInterval(async () => {
  const due = dueUpdate(Date.now(), telegramSent);
  if (!due || !TELEGRAM_TOKEN || !telegramChatId) return;
  telegramSent[due.kind] = due.iso;
  // The India-session messages are not sent on an NSE holiday.
  if (INDIA_SESSION_KINDS.has(due.kind) && !(await indiaTradedToday())) { console.log(`Telegram ${due.kind} update skipped: NSE is closed today`); return; }
  try { await sendMarketUpdate(due.kind); console.log(`Telegram ${due.kind} update sent`); }
  catch (error) { console.warn(`Telegram ${due.kind} update failed:`, error.message); telegramSent[due.kind] = ""; }
}, 30000);

app.listen(PORT, () => console.log(`AtlasTrade server running on port ${PORT}`));

subscriptionPersistence.restore().catch(()=>{});
const persistenceRecovery = setInterval(()=>{if(subscriptionPersistenceStatus==='restore-failed')subscriptionPersistence.restore().catch(()=>{});},60000);
persistenceRecovery.unref?.();

// Feed alerts: every 5 minutes the site's own data-health report is read; a source that stays unhealthy for two checks in a row is
// reported once on Telegram (and once more when it recovers). Nothing is sent when Telegram is not set up.
let healthMonitorState = healthState();
async function runHealthMonitor() {
  try {
    const res = await fetch(`${SITE_URL}/api/indices?route=health`, { signal: AbortSignal.timeout(25000) });
    if (!res.ok) return;
    const out = evaluateHealth(healthMonitorState, await res.json());
    healthMonitorState = out.state;
    for (const text of out.messages) {
      console.warn("Feed alert:", text);
      if (TELEGRAM_TOKEN && telegramChatId) await sendTelegram(fetch, TELEGRAM_TOKEN, telegramChatId, text).catch(error => console.warn("Feed alert not sent:", error.message));
    }
  } catch (error) { console.warn("Health monitor check failed:", error.message); }
}
const healthMonitorTimer = setInterval(runHealthMonitor, 5 * 60 * 1000);

// Broker session alert: one Telegram message once the Angel session has been down for five
// minutes (reminder every six hours), and one when it is back.
let sessionAlertState = {};
const sessionAlertTimer = setInterval(async () => {
  const out = sessionAlert(sessionAlertState, sessionStatus, Date.now());
  sessionAlertState = out.state;
  if (!out.message) return;
  console.warn("Session alert:", out.message);
  if (TELEGRAM_TOKEN && telegramChatId) await sendTelegram(fetch, TELEGRAM_TOKEN, telegramChatId, out.message).catch(error => console.warn("Session alert not sent:", error.message));
}, 60 * 1000);
sessionAlertTimer.unref?.();
healthMonitorTimer.unref?.();

async function refreshTradingCalendar(){try{const r=await fetch(`${SITE_URL}/api/indices?route=calendar`,{signal:AbortSignal.timeout(15000)});if(r.ok)marketCalendar.applyCalendar(await r.json());}catch{}}
refreshTradingCalendar();const calendarTimer=setInterval(refreshTradingCalendar,6*3600000);calendarTimer.unref?.();

