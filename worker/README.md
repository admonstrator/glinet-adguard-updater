# Mirror worker

A Cloudflare Worker that keeps a copy of `update-adguardhome.sh` and of the release
files of this repository in R2, and hands them out under `app.gl-i.net/adguard`.

Why: `github.com` and `raw.githubusercontent.com` answer with header lines longer
than 4 KB. `uclient-fetch`, the `wget` of OpenWrt, stalls on those. The worker
answers with short headers and without a redirect to GitHub.

The worker only ever copies from GitHub. The build workflows tell it when there is
something new (`POST /adguard/refresh`). That call needs no secret: whoever makes it
can only make the worker catch up with GitHub. Once an hour a cron trigger does the
same, in case a call got lost. Hashes are not checked here: the script checks the
binary against `checksums.txt` as before.

| Address | What |
|---|---|
| `/adguard`, `/adguard-update` | the script (`-update` is what older scripts ask for) |
| `/adguard/releases/latest/<file>` | a file of the newest stable release |
| `/adguard/releases/prerelease/<file>` | a file of the testing build |
| `/adguard/releases/<tag>/<file>` | a file of an older release (those in GitHub's release feed, about the last nine) |
| `/adguard/releases.txt` | the mirrored stable tags, newest first (`--select-release`) |
| `/adguard/status` | what is mirrored, as JSON |
| `POST /adguard/refresh` | catch up with GitHub; answers like `/status` |

Everything also answers under `/adguard-next`, the address of the test phase.
A file that is not mirrored yet is redirected to GitHub. A release is served only once
all of its files are stored, so `version.txt`, `checksums.txt` and the binaries always
belong to the same build, even while the rolling prerelease is being replaced.

## Set up

Needs Node.js and the Cloudflare account that holds the zone `gl-i.net`, with
`app.gl-i.net` proxied (orange cloud). All commands run in this folder.

```bash
npx wrangler login
npx wrangler r2 bucket create glinet-adguard
npx wrangler deploy
```

Then fill the mirror. A call copies about two releases (the free plan allows 50
subrequests per call), so repeat it until `pending` is empty:

```bash
curl -s -X POST https://app.gl-i.net/adguard-next/refresh
```

## Test

```bash
npm test
```

On a router:

```bash
wget -q https://app.gl-i.net/adguard-next -O update-adguardhome.sh && AGH_MIRROR=https://app.gl-i.net/adguard-next sh update-adguardhome.sh
```

## Switch over

1. In `wrangler.toml`: set the route pattern to `app.gl-i.net/adguard*` and
   `SCRIPT_REF` to `main`, then `npx wrangler deploy`.
2. Check: `curl -sI https://app.gl-i.net/adguard` answers `200`, not `301`.
   If it still answers `301`, look for a Redirect Rule for `/adguard` in the Cloudflare
   dashboard (Rules, Redirect Rules): those run before workers and must go.

To go back, set the pattern to `app.gl-i.net/adguard-next*` again and deploy. The
origin server then answers `/adguard` as before.
