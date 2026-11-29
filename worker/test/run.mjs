// Tests for the proxy worker, without Cloudflare and without network: fetch
// answers like GitHub from a table.
//
//   node test/run.mjs

import worker from '../src/index.js';

let failed = 0;
const ok = (cond, what) => {
  if (cond) console.log(`ok   ${what}`);
  else { failed++; console.error(`FAIL ${what}`); }
};

const GH = 'https://github.com/Admonstrator/glinet-adguard-updater';
const LONG_CSP = 'default-src ' + 'x'.repeat(4200);
const files = {
  [`${GH}/releases/latest/download/AdGuardHome-linux_arm64`]: 'binary latest arm64',
  [`${GH}/releases/latest/download/version.txt`]: 'v1.0.0\n',
  [`${GH}/releases/download/prerelease/version.txt`]: 'v1.1.0-b.1\n',
  [`${GH}/releases/download/v0.107.80/checksums.txt`]: 'abc  AdGuardHome-linux_arm64\n',
  'https://raw.githubusercontent.com/Admonstrator/glinet-adguard-updater/main/update-adguardhome.sh': '#!/bin/sh\nSCRIPT_VERSION="main"\n',
  'https://raw.githubusercontent.com/Admonstrator/glinet-adguard-updater/feature/x/update-adguardhome.sh': '#!/bin/sh\nSCRIPT_VERSION="feature"\n',
};
const calls = [];
let down = false;
globalThis.fetch = async (input) => {
  const url = typeof input === 'string' ? input : input.url;
  calls.push(url);
  if (new URL(url).hostname === 'app.gl-i.net') return new Response('origin');
  if (down) throw new Error('network down');
  if (url.includes('/rate-limited/')) return new Response('slow down', { status: 429 });
  const body = files[url];
  // The real GitHub sends these with every release file; the router must never see them
  const headers = { 'content-security-policy': LONG_CSP, 'set-cookie': 'x=y' };
  if (body === undefined) return new Response('Not Found', { status: 404, headers });
  return new Response(body, { headers: { ...headers, 'content-length': String(body.length) } });
};

const env = { SCRIPT_REF: 'main' };
const call = (path, method = 'GET', e = env) => worker.fetch(new Request(`https://app.gl-i.net${path}`, { method }), e, {});
const shortHeaders = (r) => [...r.headers].every(([k, v]) => k.length + v.length < 200);

let r = await call('/adguard/releases/latest/AdGuardHome-linux_arm64');
ok(r.status === 200 && (await r.text()) === 'binary latest arm64', 'latest binary passed on');
ok(calls.at(-1) === `${GH}/releases/latest/download/AdGuardHome-linux_arm64`, 'latest is asked from GitHub as releases/latest/download');
ok(shortHeaders(r) && !r.headers.has('content-security-policy') && !r.headers.has('set-cookie'), 'none of GitHub\'s headers reach the router');
ok(r.headers.get('content-type') === 'application/octet-stream' && r.headers.get('content-length') === '19', 'content type and length are set');

ok((await (await call('/adguard/releases/prerelease/version.txt')).text()) === 'v1.1.0-b.1\n', 'prerelease version.txt');
ok((await (await call('/adguard/releases/v0.107.80/checksums.txt')).text()).includes('linux_arm64'), 'a file of a fixed tag');
ok((await (await call('/adguard-updater/releases/latest/version.txt')).text()) === 'v1.0.0\n', '/adguard-updater works the same');

r = await call('/adguard');
ok(r.status === 200 && (await r.text()).includes('SCRIPT_VERSION="main"'), '/adguard serves the script of main');
ok((await (await call('/adguard-update')).text()).includes('"main"'), '/adguard-update (older scripts) serves the script');
ok((await (await call('/adguard-updater', 'GET', { SCRIPT_REF: 'feature/x' })).text()).includes('"feature"'), 'SCRIPT_REF picks the branch');

r = await call('/adguard/releases/latest/AdGuardHome-linux_nope');
ok(r.status === 404, 'a file GitHub does not have: 404, so the download fails');
ok(shortHeaders(r), 'the 404 carries no GitHub headers either');
ok((await call('/adguard/releases/rate-limited/version.txt')).status === 502, 'GitHub answers with an error: 502');
down = true;
ok((await call('/adguard/releases/latest/version.txt')).status === 502, 'GitHub unreachable: 502');
down = false;

const before = calls.length;
ok((await call('/adguard/releases/latest/..%2F..%2Fsettings')).status === 404, 'only release file names are passed on');
ok((await call('/adguard/releases/latest/README.md')).status === 404, 'other files of a release are refused');
ok((await call('/adguard/releases/../x/version.txt')).status === 404, 'no odd tags');
ok((await call('/adguard-update/releases/latest/version.txt')).status === 404, 'no releases under -update');
ok((await call('/adguard/whatever')).status === 404, 'unknown address under /adguard: 404');
ok(calls.length === before, 'refused requests never reach GitHub');
ok((await call('/adguard/releases/latest/version.txt', 'POST')).status === 405, 'POST is refused');

r = await call('/adguard/releases/latest/AdGuardHome-linux_arm64', 'HEAD');
ok(r.status === 200 && r.headers.get('content-length') === '19' && (await r.text()) === '', 'HEAD gives the length, no body');

ok((await (await call('/adguard-beta')).text()) === 'origin', 'other addresses on the route go to the origin server');

if (failed) { console.error(`\n${failed} failed`); process.exit(1); }
console.log('\nall passed');
