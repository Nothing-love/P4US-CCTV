/**
 * Sinkron katalog K3I → DB: kamera mana yang ada, dan mana yang online.
 *
 * Kamera lama (id cctv_…, katalog K3I versi lama) dicocokkan lewat nama +
 * koordinat dan diberi k3i_id. Kamera baru ditambahkan HANYA bila sedang online,
 * supaya daftar tidak penuh kamera mati. Status ditulis dari K3I, karena K3I
 * mengeceknya dari jaringan yang bisa menjangkau kameranya.
 */
const { getDb, transaction } = require('../db/database');
const k3iBridge = require('./k3iBridge');

const SYNC_MS = 10 * 60_000;
// Jenis lain (HTTPS/WSS/MJPEG) berupa halaman embed; Bali Tower sudah kita punya langsung.
const PLAYABLE = new Set(['HLS', 'RTSP']);
let inflight = null;

const keyOf = (name, lat, lng) => `${String(name).toLowerCase().replace(/[^a-z0-9]/g, '')}|${Number(lat).toFixed(3)}|${Number(lng).toFixed(3)}`;

function ownerOf(c) {
  if (c.cluster_slug === 'korlantas') return `Korlantas · ${c.project_name}`;
  return /jasa ?marga/i.test(c.project_name) ? 'Jasa Marga · K3I' : `${c.project_name} · K3I`;
}

// Sama dgn aturan kategori di db/database.js (dihitung ulang tiap server start).
function categoryOf(owner) {
  return /^Korlantas/.test(owner) ? 'Korlantas' : /^Jasa Marga/.test(owner) ? 'Jasa Marga'
    : /polda/i.test(owner) ? 'Kamera IP (Polda/ISP)' : 'Lainnya';
}

async function run() {
  const cams = (await k3iBridge.getCameras()).filter((c) => c.id && PLAYABLE.has(c.link_type));
  const db = getDb();
  const known = new Map(db.prepare('SELECT k3i_id, id FROM cameras WHERE k3i_id IS NOT NULL').all().map((r) => [r.k3i_id, r.id]));
  const legacy = new Map();
  for (const r of db.prepare("SELECT id, name, lat, lng FROM cameras WHERE id LIKE 'cctv_%' AND k3i_id IS NULL").all()) {
    const k = keyOf(r.name, r.lat, r.lng);
    legacy.set(k, [...(legacy.get(k) || []), r.id]);
  }

  const update = db.prepare(`UPDATE cameras SET k3i_id = @k3i, k3i_active = @on,
    health_status = @health, last_checked = unixepoch() WHERE id = @id`);
  const insert = db.prepare(`
    INSERT INTO cameras (id, k3i_id, name, type, link_type, scheme, host, owner, access_class, link,
      endpoint_kind, province_name, lat, lng, group_name, category, k3i_active, health_status, last_checked)
    VALUES (@id, @k3i, @name, 'CCTV', 'K3I', 'https', 'k3i', @owner, 'OPEN_NO_AUTH', @link,
      'stream', 'Indonesia', @lat, @lng, @grp, @category, 1, 'LIVE', unixepoch())`);

  let updated = 0, added = 0, online = 0;
  transaction(() => {
    for (const c of cams) {
      const on = c.stream_status === 'ONLINE';
      if (on) online++;
      const id = known.get(c.id) || legacy.get(keyOf(c.name, c.latitude, c.longitude))?.shift();
      if (id) {
        updated += Number(update.run({ id, k3i: c.id, on: on ? 1 : 0, health: on ? 'LIVE' : 'DEAD' }).changes);
      } else if (on) {
        const owner = ownerOf(c);
        insert.run({
          id: `k3i_${c.id}`, k3i: c.id, name: c.name, owner, category: categoryOf(owner), link: `k3i:${c.id}`,
          lat: c.latitude ?? null, lng: c.longitude ?? null, grp: `K3I · ${c.project_name}`,
        });
        added++;
      }
    }
  });
  return { fetched: cams.length, online, updated, added, expiresAt: k3iBridge.sessionExpiresAt() };
}

function syncCatalog() {
  if (!inflight) inflight = run().finally(() => { inflight = null; });
  return inflight;
}

/** Segarkan status berkala, hanya selama sesi masih berlaku (tak pernah login). */
function start() {
  const tick = () => {
    if (k3iBridge.hasSession()) syncCatalog().catch((e) => console.warn('Sync K3I:', e.message));
  };
  tick();
  setInterval(tick, SYNC_MS);
}

module.exports = { syncCatalog, start };
