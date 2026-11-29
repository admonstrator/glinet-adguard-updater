// Mirror of update-adguardhome.sh and the release files of this repository.
//
// Routers download from here instead of from GitHub: github.com and
// raw.githubusercontent.com answer with header lines longer than 4 KB, and
// uclient-fetch (the wget of OpenWrt) stalls on those. This worker answers
// with short headers and without a redirect.
//
// The worker only ever copies from GitHub. A workflow tells it when there is
// something new (POST /refresh, no secret: a caller can only make it catch up
// with GitHub), and a cron trigger catches up once an hour in case that call
// got lost. Everything is kept in R2:
//
//   state.json                       what is mirrored and complete
//   script.sh                        the script, commit in its metadata
//   files/<tag>/<id>/<name>          release files; <id> comes from checksums.txt
//
// A release goes into state.json only when all of its files are stored, so
// version.txt, checksums.txt and the binaries always come from the same build,
// even while the rolling "prerelease" release is being replaced.
//
// Addresses, under /adguard (and /adguard-next, the address used for testing):
//   GET  /adguard, /adguard-update      the script
//   GET  /adguard/releases/<tag>/<name> a release file; <tag> may be "latest"
//   GET  /adguard/releases.txt          the mirrored stable tags, newest first
//   GET  /adguard/status                what is mirrored, as JSON
//   POST /adguard/refresh               catch up with GitHub, answers like /status

const REPO = 'Admonstrator/glinet-adguard-updater';
const GH = `https://github.com/${REPO}`;
const SCRIPT = 'update-adguardhome.sh';
const HEADERS = { 'user-agent': 'glinet-adguard-mirror' };

const STATE_KEY = 'state.json';
const SCRIPT_KEY = 'script.sh';
const PRERELEASE = 'prerelease';
const STABLE_TAG = /^v\d+\.\d+\.\d+$/;
const ANY_TAG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const FILE_NAME = /^(AdGuardHome-linux_[a-z0-9_]{1,32}|checksums\.txt|version\.txt)$/;

// A refresh contacts GitHub at most this often, unless work is left over.
const REFRESH_GAP = 20_000;
// Objects nobody refers to are deleted only when they are older than this, so a
// sync running at the same time never loses the files it has just stored.
const GC_AGE = 3600_000;

const sha256hex = async (data) =>
  [...new Uint8Array(await crypto.subtle.digest('SHA-256', typeof data === 'string' ? new TextEncoder().encode(data) : data))]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

const text = (body, status = 200, extra = {}) =>
  new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...extra } });
const json = (data, status = 200) =>
  new Response(JSON.stringify(data, null, 2) + '\n', { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });

const githubFileUrl = (tag, name) =>
  tag === 'latest' ? `${GH}/releases/latest/download/${name}` : `${GH}/releases/download/${tag}/${name}`;
const fileKey = (tag, id, name) => `files/${tag}/${id}/${name}`;

// ------------------------------------------------------------------ state

const emptyState = () => ({ script: null, latest: '', stable: [], releases: {}, checked: 0, pending: [], errors: [] });

async function loadState(env) {
  const obj = await env.BUCKET.get(STATE_KEY);
  if (!obj) return emptyState();
  try {
    return { ...emptyState(), ...JSON.parse(await obj.text()) };
  } catch {
    return emptyState();
  }
}
const saveState = (env, state) =>
  env.BUCKET.put(STATE_KEY, JSON.stringify(state), { httpMetadata: { contentType: 'application/json' } });

// The state is read on every download. Each instance keeps it for a few seconds.
let cached = null;
async function currentState(env) {
  if (cached && Date.now() - cached.at < 10_000) return cached.state;
  const state = await loadState(env);
  cached = { at: Date.now(), state };
  return state;
}

export function summary(state) {
  const pre = state.releases[PRERELEASE];
  return {
    script: state.script,
    latest: state.latest,
    prerelease: pre ? pre.version : '',
    stable: state.stable,
    pending: state.pending,
    checked: state.checked ? new Date(state.checked).toISOString() : '',
    errors: state.errors,
  };
}

// ------------------------------------------------------------------- sync

// Subrequests per invocation are limited (50 on the free plan), and every
// redirect GitHub answers with counts as one. A sync stops before the limit and
// leaves the rest for the next call.
class OutOfBudget extends Error {}
function spend(budget, n) {
  if (budget.left < n) throw new OutOfBudget();
  budget.left -= n;
}

// Which commit the branch points to. info/refs is what git itself asks; GitHub's
// API limits anonymous calls per IP address, and workers share theirs. No
// cache-busting parameter: GitHub answers 404 to any extra one.
async function branchCommit(ref, budget) {
  spend(budget, 1);
  const r = await fetch(`${GH}.git/info/refs?service=git-upload-pack`, { headers: { 'user-agent': 'git/2.43.0', 'cache-control': 'no-cache' } });
  if (!r.ok) throw new Error(`info/refs: ${r.status}`);
  const body = await r.text();
  const escaped = ref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = body.match(new RegExp(`([0-9a-f]{40}) refs/heads/${escaped}\\n`));
  if (!m) throw new Error(`info/refs: no branch ${ref}`);
  return m[1];
}

async function syncScript(env, state, budget) {
  const ref = env.SCRIPT_REF || 'main';
  const commit = await branchCommit(ref, budget);
  if (state.script && state.script.commit === commit && state.script.ref === ref) return;
  spend(budget, 1);
  // Addressed by commit, which GitHub does not cache the way it caches a branch
  const r = await fetch(`https://raw.githubusercontent.com/${REPO}/${commit}/${SCRIPT}`, { headers: HEADERS });
  const body = await r.text();
  if (!r.ok) throw new Error(`script: ${r.status}`);
  if (!body.startsWith('#!/bin/sh\n') || !/^main "\$@"$/m.test(body) || body.length > 1_000_000) throw new Error('script: not the update script');
  const version = (body.match(/^SCRIPT_VERSION="([^"]+)"/m) || [])[1] || '';
  await env.BUCKET.put(SCRIPT_KEY, body, { httpMetadata: { contentType: 'text/plain; charset=utf-8' }, customMetadata: { commit, ref, version } });
  state.script = { ref, commit, version };
}

// The tags of the last ten releases, from the feed, newest first. The feed is
// not limited the way the API is.
async function feedTags(budget) {
  spend(budget, 1);
  const r = await fetch(`${GH}/releases.atom`, { headers: HEADERS });
  if (!r.ok) throw new Error(`releases.atom: ${r.status}`);
  const body = await r.text();
  const tags = [];
  const re = /<link[^>]+href="https:\/\/github\.com\/admonstrator\/glinet-adguard-updater\/releases\/tag\/([^"]+)"/gi;
  for (const m of body.matchAll(re)) {
    let tag;
    try { tag = decodeURIComponent(m[1]); } catch { continue; }
    if (ANY_TAG.test(tag) && !tags.includes(tag)) tags.push(tag);
  }
  return tags;
}

// The tag GitHub calls latest: /releases/latest redirects to it.
async function latestTag(budget) {
  spend(budget, 1);
  const r = await fetch(`${GH}/releases/latest`, { headers: HEADERS, redirect: 'manual' });
  const m = (r.headers.get('location') || '').match(/\/releases\/tag\/([^/?#]+)$/);
  if (!m) throw new Error(`releases/latest: ${r.status}`);
  const tag = decodeURIComponent(m[1]);
  if (!ANY_TAG.test(tag)) throw new Error('releases/latest: odd tag');
  return tag;
}

async function fetchRelease(url, budget, what) {
  // two subrequests: github.com redirects to release-assets.githubusercontent.com
  spend(budget, 2);
  const r = await fetch(url, { headers: HEADERS });
  if (!r.ok) throw new Error(`${what}: ${r.status}`);
  return r;
}

// Copies one release, all files or none. Returns false when the release does not
// exist (yet).
async function syncRelease(env, state, budget, tag) {
  const have = state.releases[tag];
  // A stable tag is built once and never changes. Only the rolling prerelease
  // is checked again on every sync.
  if (have && tag !== PRERELEASE) return true;

  spend(budget, 2);
  const r = await fetch(githubFileUrl(tag, 'checksums.txt'), { headers: HEADERS });
  if (r.status === 404) return false;
  if (!r.ok) throw new Error(`${tag}/checksums.txt: ${r.status}`);
  const checksums = await r.text();
  if (checksums.length > 10_000) throw new Error(`${tag}/checksums.txt: too long`);
  const id = (await sha256hex(checksums)).slice(0, 16);
  if (have && have.id === id) return true;

  const binaries = [];
  for (const line of checksums.split('\n')) {
    const m = line.trim().match(/^[0-9a-f]{64}\s+\*?(?:\.\/)?(\S+)$/);
    if (m && FILE_NAME.test(m[1]) && m[1].startsWith('AdGuardHome-') && !binaries.includes(m[1])) binaries.push(m[1]);
  }
  if (!binaries.length) throw new Error(`${tag}/checksums.txt: no binaries listed`);

  // Everything this release needs must fit, or it is left for the next call
  // before anything is fetched.
  const missing = [];
  for (const name of [...binaries, 'version.txt']) {
    if (!(await env.BUCKET.head(fileKey(tag, id, name)))) missing.push(name);
  }
  if (budget.left < 2 * missing.length) throw new OutOfBudget();

  for (const name of missing) {
    const res = await fetchRelease(githubFileUrl(tag, name), budget, `${tag}/${name}`);
    const length = Number(res.headers.get('content-length'));
    // R2 takes a stream only with a known length
    const body = length > 0 ? res.body : await res.arrayBuffer();
    const stored = await env.BUCKET.put(fileKey(tag, id, name), body, { httpMetadata: { contentType: name.endsWith('.txt') ? 'text/plain; charset=utf-8' : 'application/octet-stream' } });
    if (!stored || !stored.size || (length > 0 && stored.size !== length)) throw new Error(`${tag}/${name}: stored ${stored ? stored.size : 0} of ${length} bytes`);
  }
  await env.BUCKET.put(fileKey(tag, id, 'checksums.txt'), checksums, { httpMetadata: { contentType: 'text/plain; charset=utf-8' } });
  const v = await env.BUCKET.get(fileKey(tag, id, 'version.txt'));
  const version = v ? (await v.text()).trim().slice(0, 64) : '';

  state.releases[tag] = { id, version, files: [...binaries, 'checksums.txt', 'version.txt'], stored: Date.now() };
  await saveState(env, state);
  return true;
}

async function collectGarbage(env, state) {
  const keep = new Set(Object.entries(state.releases).flatMap(([tag, rel]) => rel.files.map((n) => fileKey(tag, rel.id, n))));
  const old = Date.now() - GC_AGE;
  let cursor;
  do {
    const page = await env.BUCKET.list({ prefix: 'files/', cursor });
    const drop = page.objects.filter((o) => !keep.has(o.key) && new Date(o.uploaded).getTime() < old).map((o) => o.key);
    if (drop.length) await env.BUCKET.delete(drop);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}

export async function sync(env, { force = false } = {}) {
  const state = await loadState(env);
  if (!force && !state.pending.length && Date.now() - state.checked < REFRESH_GAP) return state;
  const budget = { left: Number(env.SUBREQUEST_BUDGET) || 45 };
  const errors = [];
  let pending = [];

  try { await syncScript(env, state, budget); } catch (e) { if (e instanceof OutOfBudget) pending.push('script'); else errors.push(String(e.message || e)); }

  let feed = null;
  let latest = '';
  try { latest = await latestTag(budget); } catch (e) { errors.push(String(e.message || e)); }
  try { feed = await feedTags(budget); } catch (e) { errors.push(String(e.message || e)); }

  // The newest stable release first, then the prerelease, then the older ones
  const stableTags = (feed || []).filter((t) => STABLE_TAG.test(t));
  const wanted = [...new Set([latest, PRERELEASE, ...stableTags].filter(Boolean))];
  let outOfBudget = false;
  for (const tag of wanted) {
    if (outOfBudget) { pending.push(tag); continue; }
    try {
      if (!(await syncRelease(env, state, budget, tag)) && tag === PRERELEASE) delete state.releases[PRERELEASE];
    } catch (e) {
      if (e instanceof OutOfBudget) { outOfBudget = true; pending.push(tag); } else errors.push(String(e.message || e));
    }
  }

  // Releases that left the feed are dropped, but only when the feed could be read
  if (feed && feed.length) {
    for (const tag of Object.keys(state.releases)) if (!wanted.includes(tag)) delete state.releases[tag];
  }
  if (latest && state.releases[latest]) state.latest = latest;
  const order = feed && feed.length ? stableTags : state.stable;
  state.stable = order.filter((t) => state.releases[t]);
  state.pending = pending;
  state.errors = errors.map((e) => e.replace(/[^\x20-\x7e]/g, '?').slice(0, 200)).slice(0, 10);
  state.checked = Date.now();
  await saveState(env, state);
  cached = null;
  if (!pending.length) {
    try { await collectGarbage(env, state); } catch { /* the next sync tries again */ }
  }
  return state;
}

// ---------------------------------------------------------------- serving

async function serveScript(request, env, ctx) {
  const obj = request.method === 'HEAD' ? await env.BUCKET.head(SCRIPT_KEY) : await env.BUCKET.get(SCRIPT_KEY);
  if (!obj) {
    ctx.waitUntil(sync(env).catch(() => {}));
    return Response.redirect(`https://raw.githubusercontent.com/${REPO}/${env.SCRIPT_REF || 'main'}/${SCRIPT}`, 302);
  }
  return new Response(request.method === 'HEAD' ? null : obj.body, {
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'content-length': String(obj.size),
      'cache-control': 'no-store',
      'x-script-commit': (obj.customMetadata && obj.customMetadata.commit) || '',
    },
  });
}

async function serveFile(request, env, ctx, tag, name) {
  if (!FILE_NAME.test(name) || !(tag === 'latest' || ANY_TAG.test(tag))) return text('not found\n', 404);
  const state = await currentState(env);
  const real = tag === 'latest' ? state.latest : tag;
  const rel = real && state.releases[real];
  const obj = rel && rel.files.includes(name)
    ? request.method === 'HEAD' ? await env.BUCKET.head(fileKey(real, rel.id, name)) : await env.BUCKET.get(fileKey(real, rel.id, name))
    : null;
  if (!obj) {
    // Not mirrored (yet): GitHub has it, with the long headers
    if (!state.checked) ctx.waitUntil(sync(env).catch(() => {}));
    return Response.redirect(githubFileUrl(tag, name), 302);
  }
  return new Response(request.method === 'HEAD' ? null : obj.body, {
    headers: {
      'content-type': obj.httpMetadata && obj.httpMetadata.contentType ? obj.httpMetadata.contentType : 'application/octet-stream',
      'content-length': String(obj.size),
      'cache-control': 'no-store',
      'x-release-tag': real,
    },
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const m = url.pathname.match(/^\/adguard(?:-next)?(-update)?(\/.*)?$/);
    // Anything else on the route belongs to the origin server
    if (!m) return fetch(request);
    const rest = m[1] ? (m[2] ? null : '') : (m[2] || '');
    const read = request.method === 'GET' || request.method === 'HEAD';

    if (rest === '' || rest === '/') return read ? serveScript(request, env, ctx) : text('method not allowed\n', 405);
    if (rest === '/refresh') {
      if (request.method !== 'POST') return text('method not allowed\n', 405);
      return json(summary(await sync(env)));
    }
    if (!read) return text('method not allowed\n', 405);
    if (rest === '/status') return json(summary(await currentState(env)));
    if (rest === '/releases.txt') {
      const state = await currentState(env);
      return text(state.stable.length ? state.stable.join('\n') + '\n' : '', state.stable.length ? 200 : 503);
    }
    const f = rest && rest.match(/^\/releases\/([^/]+)\/([^/]+)$/);
    if (f) return serveFile(request, env, ctx, f[1], f[2]);
    return text('not found\n', 404);
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(sync(env, { force: true }));
  },
};
