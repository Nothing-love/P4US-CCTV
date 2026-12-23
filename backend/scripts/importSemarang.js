/**
 * Importer CCTV Kota Semarang (PANTAUSEMAR — Diskominfo Kota Semarang).
 * Daftar kamera diambil lewat semarangResolver (lihat di sana soal UUID stream
 * yang berganti). Id kamera = `semarang_<links.id>` yang tetap.
 *
 * Impor versi lama memakai UUID sebagai id. Baris itu DIGANTI NAMA (dicocokkan
 * nama + koordinat) agar slot & rekaman yang menunjuk ke sana tidak putus;
 * sisanya yang tak ada lagi di portal dihapus. Aman dijalankan ulang.
 *
 * Jalankan:  node backend/scripts/importSemarang.js   (npm run import-semarang)
 */
require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });
const { initDatabase, getDb, transaction } = require('../db/database');
const { fetchCameras, saveLinks } = require('../services/semarangResolver');

const keyOf = (c) => `${c.name}|${Number(c.lat).toFixed(6)}|${Number(c.lng).toFixed(6)}`;

(async () => {
  initDatabase();
  const db = getDb();

  let result;
  try { result = await fetchCameras(); }
  catch (e) { console.error('Gagal ambil portal Semarang:', e.message); process.exit(1); }
  const { cams, complete } = result;
  // Data separuh bisa membuat kamera yang masih ada dikira sudah hilang.
  if (!complete || !cams.length) { console.error('Portal Semarang tidak lengkap terbaca — DB tidak diubah, coba lagi nanti.'); process.exit(1); }
  console.log('Kamera di portal:', cams.length);

  const old = new Map();     // kunci → [id lama]
  for (const r of db.prepare("SELECT id, name, lat, lng FROM cameras WHERE id GLOB 'semarang_*-*'").all()) {
    old.set(keyOf(r), [...(old.get(keyOf(r)) || []), r.id]);
  }

  const exists = db.prepare('SELECT 1 FROM cameras WHERE id = ?');
  const renames = ['UPDATE cameras SET id = ? WHERE id = ?', 'UPDATE user_camera_slots SET camera_id = ? WHERE camera_id = ?',
    'UPDATE recordings SET camera_id = ? WHERE camera_id = ?'].map((q) => db.prepare(q));
  const ins = db.prepare(`
    INSERT INTO cameras
      (id, name, type, link_type, scheme, host, owner, access_class, link,
       endpoint_kind, province_code, province_name, lat, lng, group_name, category)
    VALUES
      (@id, @name, 'CCTV', 'M3U8', 'https', 'livepantau.semarangkota.go.id',
       'Diskominfo Kota Semarang', 'OPEN_NO_AUTH', @url,
       'stream', 'JATENG', 'Jawa Tengah', @lat, @lng, 'Semarang \u00b7 PANTAUSEMAR', 'Pemda / Dishub')
  `);

  let renamed = 0, added = 0, removed = 0;
  transaction(() => {
    db.exec('PRAGMA defer_foreign_keys = ON');
    for (const c of cams) {
      if (exists.get(c.id)) continue;
      const oldId = old.get(keyOf(c))?.shift();
      if (oldId) { for (const q of renames) q.run(c.id, oldId); renamed++; }
      else { ins.run(c); added++; }
    }
    removed = Number(db.prepare(`DELETE FROM cameras WHERE id GLOB 'semarang_*-*'
      AND id NOT IN (SELECT camera_id FROM recordings)`).run().changes);
  });
  const links = saveLinks(cams);

  console.log(`ID dipindah: ${renamed} | baru: ${added} | lama dihapus: ${removed} | URL disegarkan: ${links}`);
})();
