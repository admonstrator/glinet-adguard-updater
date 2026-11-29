# Proxy worker

A Cloudflare Worker under `app.gl-i.net/adguard` that passes the update script and
the release files of this repository on to the routers.

Why: `github.com` answers release downloads with two redirects whose
`content-security-policy` header is longer than 4 KB. `uclient-fetch`, the `wget` of
OpenWrt, stalls on header lines that long. The worker follows the redirects itself
and hands the router only the file, with short headers.

Nothing is stored: every download is fetched from GitHub when it is asked for. Only
release files of this repository (`AdGuardHome-linux_*`, `checksums.txt`,
`version.txt`) and the script are passed on, so the worker is no open proxy.

| Address | What |
|---|---|
| `/adguard`, `/adguard-update` | the script (`-update` is what older scripts ask for) |
| `/adguard/releases/latest/<file>` | a file of the newest stable release |
| `/adguard/releases/prerelease/<file>` | a file of the testing build |
| `/adguard/releases/<tag>/<file>` | a file of any other release |

Everything also answers under `/adguard-updater`, the address of the test phase. A file
GitHub does not have answers 404, an error at GitHub 502. Other addresses on the route
(`/adguard-something`) go on to the origin server.

## Set up

Needs Node.js and the Cloudflare account that holds the zone `gl-i.net`, with
`app.gl-i.net` proxied (orange cloud). No storage, no secrets. In this folder:

```bash
npx wrangler deploy
```

## Test

```bash
npm test
```

On a router:

```bash
wget -q https://app.gl-i.net/adguard-updater -O update-adguardhome.sh && AGH_PROXY=https://app.gl-i.net/adguard-updater sh update-adguardhome.sh
```

## Switch over

1. In `wrangler.toml`: set the route pattern to `app.gl-i.net/adguard*` and
   `SCRIPT_REF` to `main`, then `npx wrangler deploy`.
2. Check: `curl -sI https://app.gl-i.net/adguard` answers `200`, not `301`.
   If it still answers `301`, look for a Redirect Rule for `/adguard` in the Cloudflare
   dashboard (Rules, Redirect Rules): those run before workers and must go.

To go back, set the pattern to `app.gl-i.net/adguard-updater*` again and deploy. The
origin server then answers `/adguard` as before.
