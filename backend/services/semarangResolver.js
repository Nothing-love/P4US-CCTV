/**
 * Resolver stream SEGAR CCTV Kota Semarang (PANTAUSEMAR — Diskominfo Semarang).
 *
 * Portal https://pantausemar.semarangkota.go.id menyematkan daftar kamera di
 * variabel `cctvs` pada HTML tiap kategori. UUID di URL stream-nya BERGANTI
 * (seluruh UUID impor November sudah 404 di Desember), sedangkan `links[].id`
 * tetap. Jadi kamera kita memakai id `semarang_<links.id>` dan URL-nya diambil
 * ulang dari portal: saat kamera diputar, dan berkala agar health-check tidak
 * memvonis DEAD karena URL basi.
 */
const axios = require('axios');
const { getDb, transaction } = require('../db/database');

const BASE = 'https://pantausemar.semarangkota.go.id/';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const TTL_MS = 120_000;
const SYNC_MS = 15 * 60_000;
const MAX_WAIT_MS = 8000;    // portal kadang menggantung; jangan menahan /info

const index = new Map();     // id kamera → { id, name, url, lat, lng }
let checkedAt = 0;
let inflight = null;

// Ambil array JSON yg di-assign ke `cctvs = [ ... ]` di HTML (balanced bracket,
// sadar string agar tak terpotong oleh ']' di dalam teks).
function extractCctvs(html) {
  const m = html.match(/cctvs\s*=\s*\[/);
  if (!m) return null;
  const s = html.indexOf('[', m.index);
  let depth = 0, inStr = false, esc = false, j = s;
  for (; j < html.length; j++) {
    const c = html[j];
    if (esc) { esc = false; continue; }
    if (c === '\\') { esc = true; continue; }
    if (c === '"') inStr = !inStr;
    else if (!inStr) { if (c === '[') depth++; else if (c === ']') { depth--; if (depth === 0) { j++; break; } } }
  }
  try { return JSON.parse(html.slice(s, j)); } catch { return null; }
}

const num = (v) => { const n = parseFloat(v); return Number.isFinite(n) ? n : null; };

// Portal sering menggantung / balas 525 sesaat, padahal normalnya < 1 dtk →
// timeout pendek lalu ulangi.
async function get(url, tries = 3) {
  try { return String((await axios.get(url, { timeout: 10000, headers: { 'User-Agent': UA } })).data); }
  catch (e) { if (tries <= 1) throw e; return get(url, tries - 1); }
}

function addToIndex(cctvs) {
  for (const o of cctvs) for (const l of (o.links || [])) {
    if (!l.id || !/^https:\/\/livepantau\.semarangkota\.go\.id\/.+\.m3u8/i.test(l.url || '')) continue;
    const id = `semarang_${l.id}`;
    index.set(id, { id, name: (l.name || o.owner_name || 'CCTV Semarang').trim(), url: l.url, lat: num(o.lat), lng: num(o.lng) });
  }
}

/** Segarkan indeks. Kategori yang gagal dilewati (entri lamanya dipertahankan). */
async function fetchCameras() {
  const html = await get(BASE);
  const cats = [...new Set([...html.matchAll(/cctv_category_id=([0-9a-f-]{36})/gi)].map((m) => m[1]))];
  let failed = 0;
  await Promise.all(cats.map(async (c) => {
    try {
      const cctvs = extractCctvs(await get(`${BASE}?cctv_category_id=${c}`));
      if (cctvs) addToIndex(cctvs); else failed++;
    } catch { failed++; }
  }));
  return { cams: [...index.values()], complete: cats.length > 0 && failed === 0 };
}

/** Tulis URL terbaru ke DB; status lama milik URL lama, jadi dikembalikan UNKNOWN. */
function saveLinks(cams) {
  const upd = getDb().prepare(`UPDATE cameras SET link = @url, health_status = 'UNKNOWN', last_checked = NULL
    WHERE id = @id AND link <> @url`);
  let changed = 0;
  transaction(() => { for (const c of cams) changed += Number(upd.run({ id: c.id, url: c.url }).changes); });
  return changed;
}

function refresh() {
  if (!inflight && Date.now() - checkedAt > TTL_MS) {
    inflight = fetchCameras()
      .then(({ cams }) => saveLinks(cams))
      .catch((e) => console.warn('Semarang: URL stream gagal disegarkan —', e.message))
      .finally(() => { checkedAt = Date.now(); inflight = null; });
  }
  return inflight;
}

/** URL stream terkini utk kamera `semarang_<id>`, atau null. */
async function resolveById(id) {
  await Promise.race([refresh(), new Promise((r) => setTimeout(r, MAX_WAIT_MS))]);
  return index.get(id)?.url || null;
}

function start() {
  refresh();
  setInterval(refresh, SYNC_MS);
}

module.exports = { fetchCameras, saveLinks, resolveById, start };
