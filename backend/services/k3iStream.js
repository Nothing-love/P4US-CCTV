/**
 * Pemutaran kamera lewat K3I.
 *
 * K3I memberi URL putar per kamera. Untuk kamera RTSP internal, K3I me-relay-nya
 * jadi HLS di cctv-relay.k3i-korlantas.id/cctv/<id>/…?token=<token sesi operator>.
 * Karena token itu membuka akun operator, URL yang keluar dari server selalu
 * TANPA token (hide); token dipasang lagi di sini saat server mengambilnya (sign).
 */
const k3iBridge = require('./k3iBridge');
const { K3iError } = k3iBridge;

const RELAY_HOST = 'cctv-relay.k3i-korlantas.id';
const TTL_MS = 5 * 60_000;
const streams = new Map();      // id K3I → { url (bertoken), publicUrl, relay, at }
const inflight = new Map();
let pausedUntil = 0;            // kuota relay / rate-limit K3I: patuhi Retry-After

function relayId(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.hostname === RELAY_HOST ? (u.pathname.match(/^\/cctv\/([\w-]+)\//) || [])[1] || null : null;
  } catch { return null; }
}

/** Buang token dari URL relay (URL lain dikembalikan apa adanya). */
function hide(url) {
  if (!relayId(url)) return url;
  const u = new URL(url);
  u.searchParams.delete('token');
  return u.href;
}

async function open(id) {
  const now = Date.now();
  if (now < pausedUntil) throw new K3iError(`Kuota relay K3I penuh — coba lagi ${Math.ceil((pausedUntil - now) / 1000)} detik lagi`, 429);
  try {
    const d = await k3iBridge.getStream(id);
    if (!d?.url || d.kind !== 'HLS') throw new K3iError('Jenis stream K3I ini belum didukung', 415);
    const s = { url: d.url, publicUrl: hide(d.url), relay: !!relayId(d.url), at: now };
    streams.set(id, s);
    return s;
  } catch (e) {
    if (e.status === 429) pausedUntil = now + (e.retryAfter || 10) * 1000;
    throw e;
  }
}

/** URL putar terkini satu kamera; fresh=true memaksa minta ulang ke K3I. */
function get(id, { fresh = false } = {}) {
  const s = streams.get(id);
  if (!fresh && s && Date.now() - s.at < TTL_MS) return Promise.resolve(s);
  if (!inflight.has(id)) inflight.set(id, open(id).finally(() => inflight.delete(id)));
  return inflight.get(id);
}

/** Pasang kembali token untuk URL relay yang pernah dibuka server ini. */
function sign(url) {
  const s = streams.get(relayId(url));
  if (!s) return url;
  const u = new URL(url);
  u.searchParams.set('token', new URL(s.url).searchParams.get('token') || '');
  return u.href;
}

setInterval(() => {
  for (const [id, s] of streams) if (Date.now() - s.at > 24 * 3600_000) streams.delete(id);
}, 3600_000).unref();

module.exports = { get, sign, hide, relayId };
