// day-song.js serving: the one latest file, its info, and Range answers for
// Safari. recordDaySong itself drives a browser and goes untested here (see
// vitest.config.js); it was checked end to end against the live play tab.
import { describe, it, expect } from 'vitest';
import { DAY_SONG_KEY, daySongInfo, daySongAudio } from '../src/day-song.js';

function fakeClips(bytes, meta) {
  return {
    async head(k) { return k === DAY_SONG_KEY && bytes ? { customMetadata: meta, etag: 'e1' } : null; },
    async get(k, opts) {
      if (k !== DAY_SONG_KEY || !bytes) return null;
      let offset = 0, length = bytes.length, range;
      const h = opts && opts.range && opts.range.get('Range');
      if (h) {
        const [a, b] = h.replace('bytes=', '').split('-').map(Number);
        offset = a; length = (Number.isNaN(b) ? bytes.length - 1 : b) - a + 1;
        range = { offset, length };
      }
      return {
        size: bytes.length, range, httpEtag: '"e1"',
        body: bytes.slice(offset, offset + length),
        writeHttpMetadata(hd) { hd.set('Content-Type', 'audio/wav'); },
      };
    },
  };
}
const CORS = { 'Access-Control-Allow-Origin': '*' };

describe('day song', () => {
  it('says 404 with no cache before the first recording', async () => {
    const env = { CLIPS: fakeClips(null) };
    const r = await daySongInfo(env, CORS);
    expect(r.status).toBe(404);
    expect(r.headers.get('Cache-Control')).toBe('no-store');
    expect((await daySongAudio(new Request('https://x/api/day-song'), env, CORS)).status).toBe(404);
  });

  it('gives a URL that changes with the day', async () => {
    const env = { CLIPS: fakeClips(new Uint8Array(100), { date: '2026-12-06', seconds: '17.1' }) };
    const j = await (await daySongInfo(env, CORS)).json();
    expect(j).toEqual({ date: '2026-12-06', seconds: 17.1, url: '/api/day-song?d=2026-12-06' });
  });

  it('serves the whole file, and 206 for a range', async () => {
    const bytes = Uint8Array.from({ length: 100 }, (_, i) => i);
    const env = { CLIPS: fakeClips(bytes, { date: '2026-12-06' }) };
    const full = await daySongAudio(new Request('https://x/api/day-song'), env, CORS);
    expect(full.status).toBe(200);
    expect(full.headers.get('Content-Length')).toBe('100');
    expect(full.headers.get('Accept-Ranges')).toBe('bytes');
    expect(full.headers.get('Access-Control-Allow-Origin')).toBe('*');
    const part = await daySongAudio(new Request('https://x/api/day-song', { headers: { Range: 'bytes=0-1' } }), env, CORS);
    expect(part.status).toBe(206);
    expect(part.headers.get('Content-Range')).toBe('bytes 0-1/100');
    expect(new Uint8Array(await part.arrayBuffer())).toEqual(Uint8Array.from([0, 1]));
  });
});
