/**
 * Tanya kamera RTSP apakah videonya benar-benar ada (RTSP DESCRIBE + login).
 *
 * Port 554 yang terbuka TIDAK berarti kamera hidup: banyak yang menolak sandi
 * (401), kanalnya tak ada (404), atau menerima koneksi lalu bungkam. Jawaban
 * DESCRIBE juga menyebut codec-nya, jadi tak perlu ffprobe sebelum memutar.
 */
const net = require('net');
const { createHash } = require('crypto');

const md5 = (s) => createHash('md5').update(s).digest('hex');

function authHeader(challenge, user, pass, uri) {
  if (/^basic/i.test(challenge)) return `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
  const get = (k) => (challenge.match(new RegExp(`${k}="?([^",]+)"?`, 'i')) || [])[1];
  const realm = get('realm') || '', nonce = get('nonce') || '';
  const ha1 = md5(`${user}:${realm}:${pass}`), ha2 = md5(`DESCRIBE:${uri}`);
  const head = `Digest username="${user}", realm="${realm}", nonce="${nonce}", uri="${uri}"`;
  if (!/auth/i.test(get('qop') || '')) return `${head}, response="${md5(`${ha1}:${nonce}:${ha2}`)}"`;
  const cnonce = md5(String(Math.random())).slice(0, 8);
  return `${head}, qop=auth, nc=00000001, cnonce="${cnonce}", response="${md5(`${ha1}:${nonce}:00000001:${cnonce}:auth:${ha2}`)}"`;
}

/**
 * @returns {Promise<{status:'LIVE'|'SLOW'|'DEAD'|'UNKNOWN', latencyMs:number|null,
 *   reason?:'AUTH'|'NO_STREAM'|'UNREACHABLE', copy?:boolean}>}
 *   copy = H.264 profil yang bisa diputar browser tanpa re-encode.
 */
function checkRtsp(url, timeoutMs = 6000) {
  let u;
  try { u = new URL(url); } catch { return Promise.resolve({ status: 'DEAD', latencyMs: null, reason: 'UNREACHABLE' }); }
  if (u.protocol !== 'rtsp:') return Promise.resolve({ status: 'UNKNOWN', latencyMs: null });

  const user = decodeURIComponent(u.username), pass = decodeURIComponent(u.password);
  const uri = `rtsp://${u.host}${u.pathname}${u.search}`;
  const start = Date.now();

  return new Promise((resolve) => {
    const sock = net.connect(u.port || 554, u.hostname.replace(/^\[|\]$/g, ''));
    let buf = '', cseq = 0;
    const done = (status, reason, copy) => {
      clearTimeout(timer);
      sock.destroy();
      resolve({ status, latencyMs: Date.now() - start, reason, copy });
    };
    const describe = (auth) => {
      buf = '';
      sock.write(`DESCRIBE ${uri} RTSP/1.0\r\nCSeq: ${++cseq}\r\nAccept: application/sdp\r\nUser-Agent: P4US\r\n${auth ? `Authorization: ${auth}\r\n` : ''}\r\n`);
    };
    const timer = setTimeout(() => done('DEAD', 'UNREACHABLE'), timeoutMs);
    sock.on('connect', () => describe());
    sock.on('error', () => done('DEAD', 'UNREACHABLE'));
    sock.on('close', () => done('DEAD', 'UNREACHABLE'));
    sock.on('data', (d) => {
      buf += d.toString('latin1');
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      const code = Number((buf.match(/^RTSP\/\d\.\d (\d+)/) || [])[1]);
      if (code === 401 && cseq === 1 && user) {
        const ch = [...buf.matchAll(/WWW-Authenticate:\s*(.+)/gi)].map((m) => m[1].trim());
        return describe(authHeader(ch.find((c) => /^digest/i.test(c)) || ch[0] || 'Basic', user, pass, uri));
      }
      if (code === 401 || code === 403) return done('DEAD', 'AUTH');
      if (code !== 200) return done('DEAD', 'NO_STREAM');
      if (buf.length - end - 4 < Number((buf.match(/Content-Length:\s*(\d+)/i) || [])[1] || 0)) return;
      const sdp = buf.slice(end);
      if (!/^m=video/m.test(sdp)) return done('DEAD', 'NO_STREAM');
      // Baseline/Main/High (42/4D/64) = 8-bit 4:2:0, aman disalin untuk browser.
      const copy = /H264\/90000/i.test(sdp) && /profile-level-id=(42|4d|64)/i.test(sdp);
      done(Date.now() - start < 2500 ? 'LIVE' : 'SLOW', undefined, copy);
    });
  });
}

// Pengecekan berkala: sandi yang ditolak berkali-kali bisa membuat NVR mengunci
// akunnya. Setelah 3 penolakan di host+user yang sama, berhenti mencoba 6 jam.
const rejected = new Map();
async function checkRtspBackground(url) {
  let key;
  try { const u = new URL(url); key = `${u.host}|${u.username}`; } catch { return checkRtsp(url); }
  const r = rejected.get(key);
  if (r && r.count >= 3 && Date.now() < r.until) return { status: 'DEAD', latencyMs: null, reason: 'AUTH' };
  const res = await checkRtsp(url);
  if (res.reason === 'AUTH') rejected.set(key, { count: (r && Date.now() < r.until ? r.count : 0) + 1, until: Date.now() + 6 * 3600_000 });
  else if (res.status !== 'DEAD') rejected.delete(key);
  return res;
}

module.exports = { checkRtsp, checkRtspBackground };
