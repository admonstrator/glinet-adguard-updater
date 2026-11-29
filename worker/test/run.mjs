// Tests for the mirror worker, without Cloudflare and without network: R2 is a
// Map, and fetch answers like GitHub from a table that each test changes.
//
//   node test/run.mjs

import worker, { sync } from '../src/index.js';

let failed = 0;
const ok = (cond, what) => {
  if (cond) console.log(`ok   ${what}`);
  else { failed++; console.error(`FAIL ${what}`); }
};

// ------------------------------------------------------------- fake R2

class Bucket {
  constructor() { this.objects = new Map(); }
  meta(key, o) {
    return { key, size: o.data.byteLength, uploaded: o.uploaded, httpMetadata: o.httpMetadata, customMetadata: o.customMetadata };
  }
  async put(key, value, opts = {}) {
    let data;
    if (typeof value === 'string') data = new TextEncoder().encode(value);
    else if (value instanceof ArrayBuffer) data = new Uint8Array(value);
    else data = new Uint8Array(await new Response(value).arrayBuffer());
    const o = { data, uploaded: new Date(), httpMetadata: opts.httpMetadata || {}, customMetadata: opts.customMetadata || {} };
    this.objects.set(key, o);
    return this.meta(key, o);
  }
  async head(key) { const o = this.objects.get(key); return o ? this.meta(key, o) : null; }
  async get(key) {
    const o = this.objects.get(key);
    if (!o) return null;
    return { ...this.meta(key, o), body: new Response(o.data).body, text: async () => new TextDecoder().decode(o.data) };
  }
  async delete(keys) { for (const k of [].concat(keys)) this.objects.delete(k); }
  async list({ prefix = '' } = {}) {
    return { objects: [...this.objects.keys()].filter((k) => k.startsWith(prefix)).map((k) => this.meta(k, this.objects.get(k))), truncated: false };
  }
}

// ------------------------------------------------------------ fake GitHub

const GH = 'https://github.com/Admonstrator/glinet-adguard-updater';
const ARCHES = ['linux_amd64', 'linux_arm64', 'linux_armv7', 'linux_mipsle_softfloat', 'linux_mips_softfloat'];
const sha = async (s) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, '0')).join('');

const gh = { releases: {}, latest: '', feed: [], scripts: {}, branches: {}, calls: [], down: new Set() };
async function addRelease(tag, version, build = 'a') {
  const files = {};
  for (const a of ARCHES) files[`AdGuardHome-${a}`] = `binary ${version} ${a} ${build}`;
  let sums = '';
  for (const [n, b] of Object.entries(files)) sums += `${await sha(b)}  ${n}\n`;
  files['checksums.txt'] = sums;
  files['version.txt'] = version + '\n';
  gh.releases[tag] = files;
}
const script = (version) => `#!/bin/sh\nSCRIPT_VERSION="${version}"\nmain() { :; }\nmain "$@"\n`;

globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === 'string' ? input : input.url;
  gh.calls.push(url);
  const u = new URL(url);
  for (const d of gh.down) if (url.includes(d)) return new Response('down', { status: 503 });
  if (u.hostname === 'app.gl-i.net') return new Response('origin', { status: 200 });
  if (url.startsWith(`${GH}.git/info/refs`)) {
    const lines = Object.entries(gh.branches).map(([b, c]) => `${c} refs/heads/${b}\n`).join('');
    return new Response(`001e# service=git-upload-pack\n${lines}`);
  }
  if (url === `${GH}/releases.atom`) {
    const entries = gh.feed.map((t) => `<entry><link rel="alternate" type="text/html" href="https://github.com/admonstrator/glinet-adguard-updater/releases/tag/${t}"/><content>&lt;a href=&quot;https://github.com/AdguardTeam/AdGuardHome/releases/tag/v9.9.9&quot;&gt;</content></entry>`).join('');
    return new Response(`<feed><link type="text/html" rel="alternate" href="https://github.com/admonstrator/glinet-adguard-updater/releases"/>${entries}</feed>`);
  }
  if (url === `${GH}/releases/latest`) {
    return new Response(null, { status: 302, headers: { location: `${GH}/releases/tag/${gh.latest}` } });
  }
  let m = url.match(/^https:\/\/raw\.githubusercontent\.com\/Admonstrator\/glinet-adguard-updater\/([0-9a-f]{40})\/update-adguardhome\.sh$/);
  if (m) return gh.scripts[m[1]] ? new Response(gh.scripts[m[1]]) : new Response('404', { status: 404 });
  m = url.match(/\/releases\/(?:latest\/download|download\/([^/]+))\/([^/]+)$/);
  if (m) {
    const rel = gh.releases[m[1] || gh.latest];
    const body = rel && rel[m[2]];
    if (body === undefined) return new Response('Not Found', { status: 404 });
    return new Response(body, { headers: { 'content-length': String(new TextEncoder().encode(body).byteLength) } });
  }
  return new Response('unexpected ' + url, { status: 599 });
};

// -------------------------------------------------------------- helpers

const env = { BUCKET: new Bucket(), SCRIPT_REF: 'main', SUBREQUEST_BUDGET: '45' };
const waits = [];
const ctx = { waitUntil: (p) => waits.push(p) };
const call = (path, method = 'GET') => worker.fetch(new Request(`https://app.gl-i.net${path}`, { method }), env, ctx);
const body = async (path) => (await call(path)).text();
const refresh = async () => (await call('/adguard/refresh', 'POST')).json();
const clock = { offset: 0 };
const realNow = Date.now;
Date.now = () => realNow() + clock.offset;
const later = (ms) => { clock.offset += ms; };

// ---------------------------------------------------------------- tests

gh.branches.main = 'a'.repeat(40);
gh.scripts['a'.repeat(40)] = script('2026.11.29.01');
const stable = ['v1.0.0', 'v0.107.80', 'v0.107.79', 'v0.107.78'];
for (const t of stable) await addRelease(t, t);
await addRelease('prerelease', 'v1.1.0-b.1');
gh.latest = 'v1.0.0';
gh.feed = ['prerelease', ...stable];

// Before anything is mirrored, everything is sent to GitHub
let r = await call('/adguard/releases/latest/AdGuardHome-linux_arm64');
ok(r.status === 302 && r.headers.get('location') === `${GH}/releases/latest/download/AdGuardHome-linux_arm64`, 'nothing mirrored: a file redirects to GitHub');
await Promise.allSettled(waits.splice(0));

// The first sync does not fit into one call
env.BUCKET = new Bucket();
let s = await refresh();
ok(s.pending.length > 0, `first refresh leaves work for the next one (pending: ${s.pending.join(' ')})`);
ok(s.latest === 'v1.0.0', 'the newest stable release is copied first');
ok(s.prerelease === 'v1.1.0-b.1', 'the prerelease is copied second');
for (let i = 0; i < 5 && s.pending.length; i++) s = await refresh();
ok(!s.pending.length && s.stable.join(' ') === stable.join(' '), `all stable releases mirrored, newest first: ${s.stable.join(' ')}`);
ok(s.errors.length === 0, `no errors: ${s.errors.join('; ')}`);
ok(s.script && s.script.version === '2026.11.29.01', 'the script is mirrored');

// Serving
ok((await body('/adguard')).includes('SCRIPT_VERSION="2026.11.29.01"'), '/adguard serves the script');
ok((await body('/adguard-update')).includes('SCRIPT_VERSION="2026.11.29.01"'), '/adguard-update (old scripts) serves the script');
ok((await body('/adguard-next')).includes('SCRIPT_VERSION'), '/adguard-next serves the script');
r = await call('/adguard/releases/latest/AdGuardHome-linux_arm64');
ok(r.status === 200 && (await r.text()) === 'binary v1.0.0 linux_arm64 a', 'latest binary served from R2, no redirect');
ok(r.headers.get('x-release-tag') === 'v1.0.0', 'the answer names the release');
ok((await body('/adguard/releases/latest/version.txt')).trim() === 'v1.0.0', 'latest version.txt');
ok((await body('/adguard/releases/prerelease/version.txt')).trim() === 'v1.1.0-b.1', 'prerelease version.txt');
ok((await body('/adguard/releases/v0.107.78/checksums.txt')).includes('AdGuardHome-linux_mips_softfloat'), 'checksums of an older release');
ok((await body('/adguard/releases.txt')) === stable.join('\n') + '\n', 'releases.txt lists the stable tags only');
r = await call('/adguard/releases/v0.1.0/version.txt');
ok(r.status === 302 && r.headers.get('location') === `${GH}/releases/download/v0.1.0/version.txt`, 'a release that is not mirrored redirects to GitHub');
ok((await call('/adguard/releases/latest/..%2Fstate.json')).status === 404, 'only release file names are served');
ok((await call('/adguard/releases/latest/AdGuardHome-linux_arm64', 'POST')).status === 405, 'POST on a file is refused');
ok((await call('/adguard/refresh')).status === 405, 'GET on /refresh is refused');
ok((await body('/adguard-beta')) === 'origin', 'other addresses on the route go to the origin server');
ok((await call('/adguard/whatever')).status === 404, 'unknown address under /adguard: 404');
const head = await call('/adguard/releases/latest/AdGuardHome-linux_amd64', 'HEAD');
ok(head.status === 200 && head.headers.get('content-length') === String('binary v1.0.0 linux_amd64 a'.length), 'HEAD gives the length');

// A refresh right after another one does not ask GitHub
gh.calls = [];
await refresh();
ok(gh.calls.length === 0, 'refresh within 20 s of the last one does not contact GitHub');

// Idle sync: only the cheap checks
later(30_000);
gh.calls = [];
await refresh();
ok(gh.calls.length <= 5, `a sync with nothing new costs ${gh.calls.length} requests`);

// The prerelease is rebuilt. Until all files are copied, the old build is served whole.
await addRelease('prerelease', 'v1.1.0-b.2', 'b');
env.SUBREQUEST_BUDGET = '9';
later(30_000);
s = await refresh();
ok(s.prerelease === 'v1.1.0-b.1' && s.pending.includes('prerelease'), 'prerelease rebuild that does not fit: the old build stays');
ok((await body('/adguard/releases/prerelease/AdGuardHome-linux_arm64')) === 'binary v1.1.0-b.1 linux_arm64 a', 'old prerelease binary still served whole');
env.SUBREQUEST_BUDGET = '45';
s = await refresh();
ok(s.prerelease === 'v1.1.0-b.2' && !s.pending.length, 'after the next refresh the new prerelease is served');
ok((await body('/adguard/releases/prerelease/AdGuardHome-linux_arm64')) === 'binary v1.1.0-b.2 linux_arm64 b', 'new prerelease binary');

// Garbage: the old prerelease files go once they are an hour old
const oldKeys = () => [...env.BUCKET.objects.keys()].filter((k) => k.startsWith('files/prerelease/'));
const before = oldKeys().length;
for (const o of env.BUCKET.objects.values()) o.uploaded = new Date(realNow() - 2 * 3600_000);
later(30_000);
await refresh();
ok(before === 14 && oldKeys().length === 7, `old prerelease files deleted (${before} -> ${oldKeys().length})`);

// A new stable release
await addRelease('v1.0.1', 'v1.0.1');
gh.latest = 'v1.0.1';
gh.feed = ['v1.0.1', 'prerelease', ...stable];
later(30_000);
s = await refresh();
ok(s.latest === 'v1.0.1' && s.stable[0] === 'v1.0.1', 'a new stable release becomes latest');
ok((await body('/adguard/releases/latest/version.txt')).trim() === 'v1.0.1', 'latest/version.txt follows');

// A release that is not complete on GitHub yet does not become latest
gh.releases['v1.0.2'] = { 'checksums.txt': gh.releases['v1.0.1']['checksums.txt'] };
gh.latest = 'v1.0.2';
gh.feed = ['v1.0.2', ...gh.feed];
later(30_000);
s = await refresh();
ok(s.latest === 'v1.0.1' && s.errors.some((e) => e.includes('v1.0.2')), `an incomplete release keeps the previous latest (${s.errors[0]})`);
delete gh.releases['v1.0.2'];
gh.latest = 'v1.0.1';
gh.feed = gh.feed.slice(1);

// GitHub down: everything mirrored stays
gh.down.add('releases.atom');
gh.down.add('info/refs');
later(30_000);
s = await refresh();
ok(s.stable[0] === 'v1.0.1' && s.stable.length === 5 && s.errors.length >= 2, 'feed unreachable: the mirrored releases stay');
ok((await body('/adguard')).includes('SCRIPT_VERSION'), 'GitHub unreachable: the script is still served');
gh.down.clear();

// A new script commit; a broken one is not taken
gh.branches.main = 'b'.repeat(40);
gh.scripts['b'.repeat(40)] = script('2026.12.01.01');
later(30_000);
s = await refresh();
ok(s.script.commit === 'b'.repeat(40) && (await body('/adguard')).includes('2026.12.01.01'), 'a new commit of the script is served');
gh.branches.main = 'c'.repeat(40);
gh.scripts['c'.repeat(40)] = '<html>error</html>';
later(30_000);
s = await refresh();
ok(s.script.commit === 'b'.repeat(40) && s.errors.some((e) => e.includes('script')), 'a broken script is not taken');

// The cron trigger syncs even within the gap
gh.calls = [];
const cronWaits = [];
await worker.scheduled({}, env, { waitUntil: (p) => cronWaits.push(p) });
await Promise.all(cronWaits);
ok(gh.calls.length > 0, 'the cron trigger contacts GitHub');

// sync is exported for the tests and is the same thing /refresh does
ok(typeof sync === 'function', 'sync is exported');

if (failed) { console.error(`\n${failed} failed`); process.exit(1); }
console.log('\nall passed');
