/**
 * Sesi & API K3I Korlantas.
 *
 * API CCTV: https://api.k3i-korlantas.id/api/cctv/web (Authorization: Bearer).
 *   GET /cctv?limit=500&cursor=…   katalog + status online/offline tiap kamera
 *   GET /cctv/{id}/stream          { url, kind, relay } — URL putar terkini
 * Token berasal dari sesi browser operator (Sync K3I), atau login .env bila ada.
 *
 * Token = akses penuh akun operator: hanya boleh dikirim ke API ini dan relay
 * K3I (lihat k3iStream.js), jangan pernah sampai ke browser penonton.
 */
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const config = require('../config');

const PORTAL_ORIGIN = 'https://k3i.korlantas.polri.go.id';
const API = 'https://api.k3i-korlantas.id/api/cctv/web';
// Di folder db (bukan /tmp) agar sesi tetap ada setelah server reboot.
const CACHE_FILE = path.join(__dirname, '../db/k3i-session.json');
// Jeda minimum antar-percobaan login (berapa pun hasilnya) supaya tidak pernah
// "mengetuk" portal beruntun.
const MIN_LOGIN_INTERVAL_MS = 20_000;

let state = { token: null, expiresAt: 0, cooldownUntil: 0, consecutiveFailures: 0 };
try { state = { ...state, ...JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')) }; } catch { /* belum pernah sync */ }
let inflightLogin = null;
let lastLoginAt = 0;

function saveState() {
  try { fs.writeFileSync(CACHE_FILE, JSON.stringify(state), { mode: 0o600 }); } catch {}
}

class K3iError extends Error {
  constructor(message, status, retryAfter) { super(message); this.status = status; this.retryAfter = retryAfter; }
}

function isConfigured() { return !!(config.k3i.username && config.k3i.password); }
function hasSession() { return !!state.token && Date.now() < state.expiresAt; }
function sessionExpiresAt() { return hasSession() ? state.expiresAt : null; }

/** Clear the backoff so the next call logs in immediately (manual retry). */
function resetCooldown() {
  state.cooldownUntil = 0;
  state.consecutiveFailures = 0;
  saveState();
}

function invalidate() {
  state.token = null;
  state.expiresAt = 0;
  saveState();
}

// Ditolak berulang → tunggu 30, 60, … maks 180 menit agar akun tak terkunci.
function registerFailure() {
  state.consecutiveFailures++;
  state.cooldownUntil = Date.now() + Math.min(state.consecutiveFailures * 30, 180) * 60_000;
  saveState();
}

function useToken(jwt) {
  let exp = 0;
  try { exp = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString()).exp * 1000; } catch {}
  if (!exp) throw new K3iError('Token K3I tidak terbaca', 400);
  if (exp < Date.now()) throw new K3iError('Token K3I sudah kedaluwarsa — login ulang di portal K3I', 400);
  state = { token: jwt, expiresAt: exp - 60_000, cooldownUntil: 0, consecutiveFailures: 0 };
  saveState();
}

/** Terima tempelan apa pun yang memuat token (nilai tbp-token, header, dsb). */
function setToken(text) {
  const jwt = (String(text || '').match(/eyJ[\w-]+\.[\w-]+\.[\w-]+/) || [])[0];
  if (!jwt) throw new K3iError('Token K3I tidak ditemukan di teks yang ditempel', 400);
  useToken(jwt);
}

async function login() {
  if (!isConfigured()) throw new K3iError('Sesi K3I habis — jalankan Sync K3I', 401);
  const wait = state.cooldownUntil - Date.now();
  if (wait > 0) throw new K3iError(`Login K3I sedang cooldown (~${Math.ceil(wait / 60000)} menit lagi)`, 401);
  if (Date.now() - lastLoginAt < MIN_LOGIN_INTERVAL_MS) throw new K3iError('Login K3I baru saja dicoba — menunggu sebentar', 401);
  lastLoginAt = Date.now();

  let res;
  try {
    res = await axios.post(`${config.k3i.baseUrl}/v1/auth/login`,
      { username: config.k3i.username, password: config.k3i.password },
      { timeout: 15000, headers: { Origin: PORTAL_ORIGIN, Referer: `${PORTAL_ORIGIN}/login` }, validateStatus: () => true });
  } catch (err) {
    registerFailure();
    throw new K3iError(`Login K3I gagal (jaringan): ${err.code || err.message}`, 401);
  }
  const token = res.data?.data?.accessToken || res.data?.accessToken;
  if (res.status !== 200 || !token) {
    registerFailure();
    throw new K3iError(`Login K3I ditolak (HTTP ${res.status})`, 401);
  }
  useToken(token);
}

async function getToken() {
  if (!hasSession()) {
    if (!inflightLogin) inflightLogin = login().finally(() => { inflightLogin = null; });
    await inflightLogin;
  }
  return state.token;
}

async function apiGet(pathname, params) {
  const token = await getToken();
  let res;
  try {
    res = await axios.get(API + pathname, {
      params, timeout: 20000, maxRedirects: 0, validateStatus: () => true,
      headers: { Authorization: `Bearer ${token}`, Origin: PORTAL_ORIGIN, Referer: `${PORTAL_ORIGIN}/` },
    });
  } catch (err) { throw new K3iError(`API K3I tidak terjangkau (${err.code || err.message})`, 503); }
  if (res.status === 200) return res.data;
  if (res.status === 401) {
    if (token === state.token) invalidate();
    throw new K3iError('Sesi K3I habis — jalankan Sync K3I', 401);
  }
  throw new K3iError(res.data?.responseMessage || `API K3I HTTP ${res.status}`, res.status, Number(res.headers['retry-after']) || undefined);
}

/** Seluruh katalog (±20 permintaan @500 kamera). */
async function getCameras() {
  const all = [];
  let cursor;
  for (let page = 0; page < 100; page++) {
    const r = await apiGet('/cctv', { limit: 500, cursor });
    all.push(...(r.data || []));
    cursor = r.query?.next_cursor;
    if (!cursor) return all;
  }
  return all;
}

async function getStream(id) {
  return (await apiGet(`/cctv/${encodeURIComponent(id)}/stream`)).data;
}

module.exports = {
  K3iError, isConfigured, hasSession, sessionExpiresAt, resetCooldown, setToken, getCameras, getStream,
};
