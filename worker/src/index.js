// Proxy for the release files and the script of this repository.
//
// github.com answers release downloads with two redirects whose
// content-security-policy header is longer than 4 KB. uclient-fetch, the wget
// of OpenWrt, stalls on header lines that long. This worker follows the
// redirects itself and hands the router only the body, with short headers.
//
// Nothing is stored here: every download is fetched from GitHub when it is
// asked for. Only files of this repository's releases are passed on, so the
// worker cannot be used as an open proxy.
//
// Addresses, under /adguard (and /adguard-updater, the address used for testing):
//   GET /adguard, /adguard-update       the script (-update: what older scripts ask for)
//   GET /adguard/releases/<tag>/<name>  a release file; <tag> may be "latest"

const REPO = 'Admonstrator/glinet-adguard-updater';
const GH = `https://github.com/${REPO}`;
const SCRIPT = 'update-adguardhome.sh';
const HEADERS = { 'user-agent': 'glinet-adguard-proxy' };

const ANY_TAG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const FILE_NAME = /^(AdGuardHome-linux_[a-z0-9_]{1,32}|checksums\.txt|version\.txt)$/;

const text = (body, status) =>
  new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });

export const releaseUrl = (tag, name) =>
  tag === 'latest' ? `${GH}/releases/latest/download/${name}` : `${GH}/releases/download/${tag}/${name}`;
export const scriptUrl = (ref) => `https://raw.githubusercontent.com/${REPO}/${ref}/${SCRIPT}`;

async function pass(request, url, contentType) {
  let upstream;
  try {
    // fetch follows the redirects here, the router never sees them
    upstream = await fetch(url, { headers: HEADERS });
  } catch {
    return text('GitHub did not answer\n', 502);
  }
  if (!upstream.ok) {
    if (upstream.body) await upstream.body.cancel();
    // 404 stays 404, so curl -f and wget fail instead of storing an error page
    return text(upstream.status === 404 ? 'not found\n' : `GitHub answered ${upstream.status}\n`, upstream.status === 404 ? 404 : 502);
  }
  const headers = { 'content-type': contentType, 'cache-control': 'no-store' };
  const length = upstream.headers.get('content-length');
  if (length) headers['content-length'] = length;
  if (request.method === 'HEAD') {
    if (upstream.body) await upstream.body.cancel();
    return new Response(null, { headers });
  }
  return new Response(upstream.body, { headers });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const m = url.pathname.match(/^\/adguard(?:-updater)?(-update)?(\/.*)?$/);
    // Anything else on the route belongs to the origin server
    if (!m) return fetch(request);
    if (request.method !== 'GET' && request.method !== 'HEAD') return text('method not allowed\n', 405);

    const rest = m[2] || '';
    if (rest === '' || rest === '/') return pass(request, scriptUrl(env.SCRIPT_REF || 'main'), 'text/plain; charset=utf-8');
    const f = !m[1] && rest.match(/^\/releases\/([^/]+)\/([^/]+)$/);
    if (f && (f[1] === 'latest' || ANY_TAG.test(f[1])) && FILE_NAME.test(f[2])) {
      return pass(request, releaseUrl(f[1], f[2]), f[2].endsWith('.txt') ? 'text/plain; charset=utf-8' : 'application/octet-stream');
    }
    return text('not found\n', 404);
  },
};
