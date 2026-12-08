// The latest day's song as one audio file, for players that can't run the
// play tab's song engine (scottfriedman.ooo's birds panel).
//
// Once a night, recordDaySong() opens the play tab in Browser Rendering, taps
// the newest full day in its strip (the same one-tap path a visitor uses) and
// records what reaches the speakers to a 22 kHz mono WAV. It overwrites ONE R2
// object, so there is only ever the latest day's file:
//
//   GET /api/day-song        the WAV (Range requests answered, for Safari)
//   GET /api/day-song.json   { date, seconds, url } — url changes with the day
//
// Browser Rendering is metered: one run is about as long as the song (~20-60 s).

import puppeteer from '@cloudflare/puppeteer';

export const DAY_SONG_KEY = 'day-song/latest.wav';
const OUT_RATE = 22050;
const MAX_MS = 180000;          // give up on a song that never ends
const SILENT_END_S = 3;         // this long of silence after sound = the end
const FLOOR = 0.002;            // below this a sample counts as silence

// Runs in the page before its own scripts: every node the play tab connects to
// the speakers is also fed to a recorder. Nothing else about the page changes.
const TAP = `(() => {
  const rec = window.__daySongRec = { on: false, sr: 0, chunks: [], lastLoud: 0, t: 0 };
  const connect = AudioNode.prototype.connect;
  const seen = new WeakSet();
  AudioNode.prototype.connect = function (dest, ...rest) {
    const out = connect.call(this, dest, ...rest);
    try {
      if (dest instanceof AudioDestinationNode && !seen.has(this)) {
        seen.add(this);
        const c = this.context, sp = c.createScriptProcessor(4096, 1, 1);
        rec.sr = c.sampleRate;
        sp.onaudioprocess = (e) => {
          const d = e.inputBuffer.getChannelData(0);
          let loud = false;
          for (let i = 0; i < d.length; i += 3) if (Math.abs(d[i]) > ${FLOOR}) { loud = true; break; }
          if (loud) { rec.on = true; rec.lastLoud = rec.t; }
          if (rec.on) rec.chunks.push(Float32Array.from(d));
          rec.t += d.length / c.sampleRate;
        };
        connect.call(this, sp); connect.call(sp, c.destination);
      }
    } catch (e) {}
    return out;
  };
})();`;

// The local calendar date a day ago, in the station's zone.
function yesterdayIso(env) {
  const zone = (env.TZ_NAME || 'UTC').trim();
  return new Date(Date.now() - 86400000).toLocaleDateString('en-CA', { timeZone: zone });
}

export async function recordDaySong(env) {
  const zone = (env.TZ_NAME || 'UTC').trim();
  const want = yesterdayIso(env);
  const browser = await puppeteer.launch(env.BROWSER);
  try {
    const page = await browser.newPage();
    await page.emulateTimezone(zone);           // the page's "yesterday" = the station's
    await page.evaluateOnNewDocument(TAP);
    await page.goto(String(env.PAGES_BASE).replace(/\/$/, '') + '/#play', { waitUntil: 'load', timeout: 45000 });
    await page.waitForSelector('.pd-day[data-date]', { timeout: 45000 });
    // Yesterday if it had calls; else the newest full day that did.
    const date = await page.evaluate((want) => {
      const ok = [...document.querySelectorAll('.pd-day[data-date]:not([disabled])')].map((b) => b.dataset.date);
      if (ok.includes(want)) return want;
      const full = ok.filter((d) => d < want);
      return full.length ? full[full.length - 1] : null;
    }, want);
    if (!date) return { ok: false, reason: 'no day with calls in the strip' };
    await page.click(`.pd-day[data-date="${date}"]`);   // a real click: the page may start sound

    const t0 = Date.now();
    for (;;) {
      await new Promise((r) => setTimeout(r, 1000));
      const s = await page.evaluate(() => {
        const r = window.__daySongRec;
        return { on: r.on, quiet: r.t - r.lastLoud };
      });
      if (s.on && s.quiet >= SILENT_END_S) break;
      if (Date.now() - t0 > MAX_MS) return { ok: false, reason: s.on ? 'song never ended' : 'no sound' };
    }
    // Build the WAV in the page (Float32 → 22 kHz Int16), hand it back as base64.
    const out = await page.evaluate((rate, floor) => {
      const r = window.__daySongRec;
      let n = 0; for (const c of r.chunks) n += c.length;
      const all = new Float32Array(n); let o = 0;
      for (const c of r.chunks) { all.set(c, o); o += c.length; }
      let end = all.length; while (end > 0 && Math.abs(all[end - 1]) < floor) end--;
      end = Math.min(all.length, end + Math.round(r.sr * 0.5));
      const step = r.sr / rate, len = Math.floor(end / step);
      const buf = new ArrayBuffer(44 + len * 2), v = new DataView(buf);
      const str = (p, s) => { for (let i = 0; i < s.length; i++) v.setUint8(p + i, s.charCodeAt(i)); };
      str(0, 'RIFF'); v.setUint32(4, 36 + len * 2, true); str(8, 'WAVEfmt ');
      v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
      v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
      str(36, 'data'); v.setUint32(40, len * 2, true);
      for (let i = 0; i < len; i++) {
        // average the source samples this output sample covers (a light low-pass)
        const a = Math.floor(i * step), b = Math.max(a + 1, Math.floor((i + 1) * step));
        let sum = 0; for (let k = a; k < b; k++) sum += all[k];
        const x = Math.max(-1, Math.min(1, sum / (b - a)));
        v.setInt16(44 + i * 2, x * 32767, true);
      }
      const bytes = new Uint8Array(buf); let bin = '';
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      return { b64: btoa(bin), seconds: len / rate };
    }, OUT_RATE, FLOOR);
    if (out.seconds < 2) return { ok: false, reason: 'recording too short' };
    const bytes = Uint8Array.from(atob(out.b64), (c) => c.charCodeAt(0));
    await env.CLIPS.put(DAY_SONG_KEY, bytes, {
      httpMetadata: { contentType: 'audio/wav' },
      customMetadata: { date, seconds: out.seconds.toFixed(1), recordedAt: new Date().toISOString() },
    });
    return { ok: true, date, seconds: out.seconds, bytes: bytes.length };
  } finally {
    await browser.close();
  }
}

export async function daySongInfo(env, cors) {
  const head = await env.CLIPS.head(DAY_SONG_KEY);
  const headers = { 'Content-Type': 'application/json; charset=utf-8', ...cors };
  if (!head) return new Response(JSON.stringify({ date: null }), { status: 404, headers: { ...headers, 'Cache-Control': 'no-store' } });
  const m = head.customMetadata || {};
  return new Response(JSON.stringify({
    date: m.date || null,
    seconds: m.seconds ? Number(m.seconds) : null,
    url: `/api/day-song?d=${encodeURIComponent(m.date || head.etag)}`,   // a new day = a new URL, so no stale cache
  }), { headers: { ...headers, 'Cache-Control': 'public, max-age=300' } });
}

// Range-aware, because Safari's <audio> asks for bytes=0-1 first and won't
// play a file served without 206 answers.
export async function daySongAudio(request, env, cors) {
  const range = request.headers.get('Range');
  const obj = await env.CLIPS.get(DAY_SONG_KEY, range ? { range: request.headers } : undefined);
  if (!obj) return new Response('no song yet', { status: 404, headers: { ...cors, 'Cache-Control': 'no-store' } });
  const headers = new Headers(cors);
  obj.writeHttpMetadata(headers);
  headers.set('ETag', obj.httpEtag);
  headers.set('Accept-Ranges', 'bytes');
  headers.set('Cache-Control', 'public, max-age=3600');
  if (range && obj.range) {
    const { offset = 0, length = obj.size - offset } = obj.range;
    headers.set('Content-Range', `bytes ${offset}-${offset + length - 1}/${obj.size}`);
    headers.set('Content-Length', String(length));
    return new Response(obj.body, { status: 206, headers });
  }
  headers.set('Content-Length', String(obj.size));
  return new Response(obj.body, { headers });
}
