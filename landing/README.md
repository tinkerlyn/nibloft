# nibloft.com landing page

Static files served by a Cloudflare Worker with static assets only (no Worker code), named `nibloft-landing`, on the
custom domain `nibloft.com`. It lives outside the pnpm workspace on purpose: no `package.json`, nothing for the Docker
image or the lockfile.

| Path | Page |
| --- | --- |
| `/` | Tagline, "Log in" (→ https://app.nibloft.com/login) and "Register" (→ `/register`). Shows "Open workspace" (→ https://app.nibloft.com/) instead while the `nibloft_signed_in=1` cookie is there. |
| `/register` | "Nibloft is invite-only for now", with a way back and a "Log in" link. |
| anything else | `404.html`, with a 404 status. |

`nibloft_signed_in=1` is set on `nibloft.com` by the app while someone is signed in, when the app runs with
`SESSION_HINT_COOKIE_DOMAIN=nibloft.com` (see [docs/DEPLOYMENT.md](../docs/DEPLOYMENT.md)). It holds nothing else;
`public/signed-in.js` reads it before the page is painted. Security headers (a strict Content-Security-Policy: no
inline scripts or styles, nothing from other sites) are in `public/_headers`.

## Try it locally

```bash
cd landing
npx wrangler@4.165.0 dev
```

To see the signed-in version, set the cookie in the browser's console: `document.cookie = "nibloft_signed_in=1"`.

## Deploy

```bash
cd landing
npx wrangler@4.165.0 deploy
```

Wrangler takes the account from `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. The first deploy also attaches
the custom domain `nibloft.com` (its DNS zone must be on the same Cloudflare account). `npx wrangler@4.165.0 deploy
--dry-run` checks the configuration without deploying.
