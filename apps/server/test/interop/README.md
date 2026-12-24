# Interoperability fixture

Runs the real Nibloft server, on a new and empty database, for an HTTP client developed somewhere else to test itself
against. The client talks HTTPS over a private Unix socket. There is no TCP port, and nothing leaves the machine. It is
opt-in: nothing starts it but the command below, and it isn't part of the server's build.

Everything in it is synthetic. Never give it real accounts, addresses or credentials.

## Prerequisites

- macOS or Linux, Node.js 22, `openssl` on the `PATH`, and this repository after `pnpm install`.
- A new folder of your own with mode `0700`, outside the checkout. Its full path can have up to 94 bytes (a Unix
  socket's path is limited to 103), so keep it short.

## Run it

From `apps/server`:

```sh
dir=$(mktemp -d "${TMPDIR:-/tmp}/nib.XXXXXX")
node --import tsx test/interop/run.ts "$dir" &
pid=$!
trap 'kill "$pid" 2>/dev/null; wait "$pid"; rm -rf "$dir"' EXIT
until [ -f "$dir/ready.json" ]; do kill -0 "$pid" || exit 1; sleep 0.2; done

# Start the client here, with "$dir" as its only input.
```

`SIGTERM` or `SIGINT` stops it: it finishes the requests in progress (five seconds at most), closes the database,
deletes what it made in the folder and exits with status 0. A failed start deletes the same and exits with status 1.
One left behind stops by itself after an hour. After a crash or `SIGKILL`, delete the folder. Use a new folder, or an
emptied one, for each run.

It prints that it is ready, that it stopped or why it failed. Requests aren't logged. The only arguments are the folder
and, if needed, [two host names](#other-host-names). Its environment is ignored apart from `PATH`.

## Other host names

The server is `shared.signup.test` and the issuer `id.console.example.test`, which have no parent domain in common. A
client that needs one, for example because a passkey only works on its own domain and the names below it, can choose
both names at the start:

```sh
node --import tsx test/interop/run.ts "$dir" --app-host notes.example.test --issuer-host id.example.test
```

They then replace the usual names everywhere: in the certificates, `ready.json`, the `Host` the server accepts, its
links and redirect address, and the only issuer it can reach. Read them from `ready.json`, and use them instead of the
usual ones in the rest of this page. The usual names are refused in such a run. Nothing else changes: both sides still
listen on their private sockets, without a port, and no name is looked up or added to the system.

Give both or neither, once each, after the folder. They have to be two different names under `.test`, in lower-case
ASCII (`xn--` for other scripts), of 64 characters at most, without a scheme, port, wildcard or final dot. Anything
else exits with status 2 before a file is made.

Nibloft's own passkeys belong to the server's full name (`notes.example.test` here), not to the parent domain: the
issuer can't use them, and its passkeys aren't Nibloft's. This is what a real deployment does too.

## The folder

| Path | Made by | What it is |
| --- | --- | --- |
| `ready.json` | fixture | Appears, complete, once the server answers. Deleted with the rest when it stops. |
| `app.sock` | fixture | The server: HTTPS (HTTP/1.1) for `https://shared.signup.test`. |
| `idp.sock` | **client** | Where the client's test issuer listens: HTTPS for `https://id.console.example.test`. |
| `tls/ca.crt` | fixture | The authority that signed both certificates. Trust it in the test client only, never on the system. |
| `tls/issuer.crt`, `tls/issuer.key` | fixture | The certificate and key the test issuer has to use. |
| `tls/app.crt`, `tls/app.key` | fixture | The server's own. |
| `mail/000001.json`, `000002.json`… | fixture | Captured messages, in order: `{ from, to, subject, text, html }`. |
| `data/` | fixture | The database and files. Not part of the protocol: use the HTTP API. |

The certificates are made on each start and last one day. The authority's key is deleted before the server starts.
Reset links in `mail/` work like passwords for the synthetic accounts, so keep the folder private.

`ready.json` holds no secret. The paths are absolute:

```json
{
  "pid": 12345,
  "appOrigin": "https://shared.signup.test",
  "issuerOrigin": "https://id.console.example.test",
  "simulatedVersion": "0.2.0",
  "appSocket": "…/app.sock",
  "issuerSocket": "…/idp.sock",
  "ca": "…/tls/ca.crt",
  "issuerCertificate": "…/tls/issuer.crt",
  "issuerKey": "…/tls/issuer.key",
  "mail": "…/mail"
}
```

## The client's side

Connect to `appSocket`, send `shared.signup.test` as both the TLS server name and `Host`, trust `ca` alone and keep
certificate checks on. In Node.js:

```js
https.request({ socketPath: ready.appSocket, servername: "shared.signup.test", ca, agent: false,
  method: "GET", path: "/api/machine/v1/instance", headers: { host: "shared.signup.test", authorization } });
```

With curl: `curl --unix-socket "$dir/app.sock" --cacert "$dir/tls/ca.crt" https://shared.signup.test/api/health`.

The server starts with no account and no settings. The client does all of the setup through the documented HTTP API,
with nothing specific to the fixture:

| Step | Request |
| --- | --- |
| First administrator | `POST /api/setup` with `{ name, email, password, locale }` ([API.md](../../../../docs/API.md#first-administrator)). Keep the `nibloft_session` cookie. |
| E-mail | `PUT /api/admin/mail` with any SMTP settings, such as host `smtp.example.test` ([API.md](../../../../docs/API.md#e-mail-settings)). |
| Single sign-on | `PUT /api/admin/sso` with the issuer `https://id.console.example.test` ([SSO.md](../../../../docs/SSO.md#configure-it-over-http)). |
| Machine keys | `POST /api/admin/machine-keys` ([API.md](../../../../docs/API.md#machine-keys)). |
| Policy, accounts, teams | `/api/machine/v1/…` ([API.md](../../../../docs/API.md#machine-api)). |

Then it can try what people do:

| Flow | Contract |
| --- | --- |
| Password sign-in and reset | [Signing in](../../../../docs/API.md#signing-in-with-a-password), [resetting](../../../../docs/API.md#resetting-a-forgotten-password). The link in `mail/` is `https://shared.signup.test/reset/<token>`. |
| SSO sign-in | [Requests and redirects](../../../../docs/SSO.md#sign-in-requests-and-redirects), and [what the issuer has to provide](../../../../docs/SSO.md#integrating-a-separate-identity-provider). |
| Mailbox proof and teams | [Accepting an account invitation](../../../../docs/API.md#accepting-an-account-invitation), [confirming an address](../../../../docs/API.md#confirming-an-e-mail-address), also [without a password](../../../../docs/API.md#confirming-without-a-password), [joining a team](../../../../docs/API.md#accepting-team-invitations). The links in `mail/` end with `/invite/<token>` and `/confirm-email#<token>`. |
| Linking an account | [The four steps](../../../../docs/SSO.md#link-an-account-over-http). |
| iPad approval | [The request and its answer](../../../../docs/mobile/sessions.md#browser-approval-request). The only callback here is `https://nibloft.com/ipad/callback`: read the code from `redirectUrl` and never open that address. |
| Desktop approval | [Its two endpoints](../../../../docs/API.md#desktop-app-sign-in). |

Send `Origin: https://shared.signup.test`, or no `Origin`, with writes. Redirects to paths such as
`/login?sso_error=not_linked` or `/account/security?ssoLink=review` are the result to check: the pages themselves
aren't served here.

**Mail.** The SMTP settings are stored, but no mail server is ever contacted: messages go to `mail/`. A message is there
before the request that sent it is answered, except for notifications sent in the background. Ignore names starting
with a dot. Only reserved names receive mail (`.test`, `.example`, `.invalid`, `example.com`, `example.net`,
`example.org`). For other addresses, sending fails as if the provider had refused.

**Issuer.** Listen on `issuerSocket` with `issuerCertificate` and `issuerKey` before the first sign-in. The server
checks that certificate against `ca` and the name `id.console.example.test`. It can send:

- `GET <issuer>/.well-known/openid-configuration`, where the issuer may have a path but no query
- `POST` to the `token_endpoint` and `GET` to the `jwks_uri` in the last document read, both on the exact origin
  `https://id.console.example.test`

Redirects aren't followed. The client plays the browser: it takes the `Location` of `/api/auth/sso/start` to its own
authorization endpoint, then calls the callback on `appSocket`. Linking an existing account needs `auth_time`, because
strict linking is on.

## How it differs from a real deployment

- `version` in `/api/health` and in discovery says `0.2.0`, simulated so that clients see a stable release. The code is
  this checkout's: a passing run says nothing about the published 0.2.0.
- `SSO_STRICT_LINKING=true`, `DEMO_PAGE=false`, `UPDATE_CHECK=false`. The other settings keep their defaults, and the
  usual rate limits apply. Every request comes from the same address, so limits per address are shared.
- Requests go through Fastify's `inject`, after TLS. Answers are sent once complete. Live streams such as
  `GET /api/events` get `504 fixture_no_complete_answer` after 30 seconds, and WebSockets are closed.
- Paths are normalised as URLs (`/a/../b` becomes `/b`) before the server sees them.
- Bodies over 64 MiB get `413 fixture_body_too_large`, and another `Host` gets `421 fixture_wrong_host`.
- Outside the issuer, everything the server's process sends fails: requests, connections, name lookups and datagrams.
  This is a guard inside the process, not a sandbox around it.
- There is no web interface, and the hourly cleaning in `src/index.ts` doesn't run.

## Its own tests

```sh
pnpm --filter @nibloft/server exec vitest run test/interop/interop.test.ts --maxWorkers=1
```
