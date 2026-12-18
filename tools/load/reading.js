// k6 load test: people reading. Each virtual user is a reader with a book open: the library on
// start, its position saved every few seconds, clean-up edits, and a recording being made and
// played. See README.md for how to run it and what the numbers should be.
//
//   k6 run -e API=https://api.staging.example.com/api -e TOKENS=<jwt>,<jwt>,… tools/load/reading.js
//   k6 run -e API=http://host.docker.internal:8787/api tools/load/reading.js     (self-hosted, no tokens)
import http from 'k6/http';
import crypto from 'k6/crypto';
import { check, sleep } from 'k6';

const API = (__ENV.API || 'http://127.0.0.1:8787/api').replace(/\/+$/, '');
const ORIGIN = new URL(API).origin;
const TOKENS = (__ENV.TOKENS || '').split(',').filter(Boolean);

export const options = {
  scenarios: {
    readers: {
      executor: 'ramping-vus',
      stages: [
        { duration: __ENV.RAMP || '1m', target: Number(__ENV.VUS || 50) },
        { duration: __ENV.HOLD || '3m', target: Number(__ENV.VUS || 50) },
        { duration: '30s', target: 0 },
      ],
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    'http_req_duration{kind:read}': ['p(95)<300'],
    'http_req_duration{kind:write}': ['p(95)<500'],
  },
};

/** One account per token (or the one self-hosted library): which one a virtual user reads as. */
const who = (vu) => (TOKENS.length ? (vu - 1) % TOKENS.length : 0);
const headers = (i, extra = {}) => (TOKENS.length ? { Authorization: `Bearer ${TOKENS[i]}`, ...extra } : extra);
const json = (i, extra = {}) => headers(i, { 'Content-Type': 'application/json', ...extra });

/** Per account: a book (with its file, where the account may store files), a clean-up, a recording. */
export function setup() {
  const accounts = [];
  for (let i = 0; i < Math.max(1, TOKENS.length); i++) {
    const text = `A load test book for account ${i}. `.repeat(2000);
    const sha = crypto.sha256(text, 'hex');
    const me = http.get(`${API}/v1/me`, { headers: headers(i) }).json();
    if (me.storeFiles) {
      const t = http.post(`${API}/v1/files/${sha}/upload`, JSON.stringify({ size: text.length }), { headers: json(i) }).json();
      if (t) {
        http.put(t.url.startsWith('http') ? t.url : ORIGIN + t.url, text, { headers: t.headers });
        http.post(`${API}/v1/files/${sha}/commit`, null, { headers: headers(i) });
      }
    }
    const doc = http.post(`${API}/v1/documents`, JSON.stringify({
      sha256: sha, name: 'load.txt', size: text.length, kind: 'text', title: 'Load test', author: '', words: 16000, toc: [], cover: null,
    }), { headers: json(i) });
    check(doc, { 'setup: book added': (r) => r.status === 200 || r.status === 201 });
    const id = doc.json('id');
    const cleanup = http.post(`${API}/v1/documents/${id}/cleanups`, JSON.stringify({ name: 'Load' }), { headers: json(i) }).json();
    const rec = http.post(`${API}/v1/documents/${id}/recordings`,
      JSON.stringify({ cleanupId: null, voice: 'am_eric', ks: 1.3, format: 'opus24' }), { headers: json(i) }).json();
    accounts.push({ id, cid: cleanup.id, rid: rec.id });
  }
  return accounts;
}

const SEGMENT = new Uint8Array(40 * 1024).fill(7).buffer; // ~10 s of 24 kbps Opus

export default function (accounts) {
  const i = who(__VU), a = accounts[i];
  const read = { headers: headers(i), tags: { kind: 'read' } };

  check(http.get(`${API}/v1/documents`, read), { 'library 200': (r) => r.status === 200 });
  check(http.get(`${API}/v1/documents/${a.id}`, read), { 'book 200': (r) => r.status === 200 });
  const c = http.get(`${API}/v1/cleanups/${a.cid}`, read);
  let rev = c.json('rev');

  // a minute of reading: the position every 5 s, an edit now and then, recording and playing
  for (let s = 0; s < 12; s++) {
    const w = { headers: json(i), tags: { kind: 'write' } };
    check(http.patch(`${API}/v1/documents/${a.id}`, JSON.stringify({ position: { index: s * 50 + __ITER, at: Date.now() } }), w),
      { 'position 200': (r) => r.status === 200 });
    if (s % 4 === 0) {
      const r = http.put(`${API}/v1/cleanups/${a.cid}`, JSON.stringify({ marks: [], v: s }), { headers: json(i, { 'If-Match': String(rev) }), tags: { kind: 'write' } });
      // other virtual users edit the same clean-up: a 409 is the conflict check working
      check(r, { 'clean-up saved or conflict': (x) => x.status === 200 || x.status === 409 });
      rev = r.status === 200 ? r.json('rev') : http.get(`${API}/v1/cleanups/${a.cid}`, read).json('rev');
    }
    const key = `vu${__VU}-${s % 6}`; // rewrite a few keys, so storage stays bounded
    check(http.put(`${API}/v1/recordings/${a.rid}/seg/${key}`, SEGMENT, { headers: headers(i, { 'Content-Type': 'application/octet-stream' }), tags: { kind: 'write' } }),
      { 'segment 204': (r) => r.status === 204 });
    check(http.get(`${API}/v1/recordings/${a.rid}/seg/${key}`, { ...read, redirects: 0 }),
      { 'segment readable': (r) => r.status === 200 || r.status === 302 });
    sleep(5);
  }
}

export function teardown(accounts) {
  accounts.forEach((a, i) => http.del(`${API}/v1/documents/${a.id}`, null, { headers: headers(i) }));
}
