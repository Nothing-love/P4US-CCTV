/**
 * Konfigurasi PM2 untuk P4US CCTV.
 * Jalankan:  pm2 start ecosystem.config.js
 *
 * Catatan: database memakai node:sqlite (WAL) satu proses, jadi mode "fork"
 * dengan 1 instance — JANGAN pakai cluster/instances>1 (akan bentrok DB).
 */
module.exports = {
  apps: [
    {
      name: 'p4us-cctv',
      script: 'backend/server.js',
      cwd: __dirname,
      // node:sqlite butuh flag ini di Node 22.5–23.x; di Node 24+ flag diterima
      // dan tidak berpengaruh. Jadi aman untuk semua Node ≥ 22.5.
      node_args: '--experimental-sqlite',
      exec_mode: 'fork',
      instances: 1,
      autorestart: true,
      watch: false,
      // Restart karena memori memutus semua penonton; 600M terlalu mudah tercapai.
      max_memory_restart: '2G',
      kill_timeout: 5000,
      env: {
        NODE_ENV: 'production',
        PORT: 6969,
        // Bawaan 4 thread dipakai bersama DNS + baca file: health-check ribuan
        // host bisa membuat stream penonton mengantre.
        UV_THREADPOOL_SIZE: 32,
      },
      error_file: 'backend/logs/pm2-error.log',
      out_file: 'backend/logs/pm2-out.log',
      merge_logs: true,
      time: true,
    },
  ],
};
