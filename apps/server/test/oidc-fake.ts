import { createHash, randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

/** A tiny OpenID Connect provider, standing in for Microsoft Entra ID. */
export interface FakeOidc {
  issuer: string;
  clientId: string;
  clientSecret: string;
  /** Plays the provider's sign-in page: who signs in, for the URL Nibloft redirected to. Returns the callback query. */
  authorize: (
    authorizeUrl: string,
    who: {
      sub?: string;
      tid?: string;
      oid?: string;
      email?: string;
      preferred_username?: string;
      email_verified?: boolean;
      auth_time?: number;
      name?: string;
    },
  ) => string;
  close: () => Promise<void>;
}

type Who = Parameters<FakeOidc["authorize"]>[1];

/**
 * `signIn`: a browser that opens the provider's `/authorize` page is signed in as this person at once and sent back
 * to Nibloft, as a real provider does for someone already signed in there (for end-to-end runs in a real browser,
 * `oidc-fake-runner.ts`). Without it, `/authorize` answers 404 and tests play the page with `authorize()`.
 * `port`: a fixed port instead of one the system picks.
 */
export async function startFakeOidc(options: { signIn?: Who; port?: number; tokenIssuer?: string } = {}): Promise<FakeOidc> {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = {
    ...(await exportJWK(publicKey)),
    kid: "k1",
    alg: "RS256",
    use: "sig",
  };
  const clientId = "11111111-2222-3333-4444-555555555555";
  const clientSecret = "fake-client-secret";
  const codes = new Map<
    string,
    {
      claims: Record<string, unknown>;
      nonce: string;
      challenge: string;
      redirectUri: string;
    }
  >();
  let issuer = "";

  const server = http.createServer((req, res) => {
    const url = new URL(req.url!, issuer);
    const json = (status: number, body: unknown) => (
      res.writeHead(status, { "content-type": "application/json" }),
      res.end(JSON.stringify(body))
    );
    if (url.pathname.endsWith("/.well-known/openid-configuration")) {
      return json(200, {
        issuer: options.tokenIssuer ?? issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/keys`,
      });
    }
    if (url.pathname.endsWith("/keys")) return json(200, { keys: [jwk] });
    if (url.pathname.endsWith("/authorize") && req.method === "GET" && options.signIn) {
      try {
        const query = issue(url.href, options.signIn);
        res.writeHead(302, { location: `${url.searchParams.get("redirect_uri")}?${query}`, "cache-control": "no-store" });
        return res.end();
      } catch {
        return json(400, { error: "invalid_request" });
      }
    }
    if (url.pathname.endsWith("/token") && req.method === "POST") {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", async () => {
        const p = new URLSearchParams(raw);
        const grant = codes.get(p.get("code") ?? "");
        codes.delete(p.get("code") ?? "");
        if (
          p.get("client_id") !== clientId ||
          p.get("client_secret") !== clientSecret
        )
          return json(401, { error: "invalid_client" });
        if (!grant || grant.redirectUri !== p.get("redirect_uri"))
          return json(400, { error: "invalid_grant" });
        const challenge = createHash("sha256")
          .update(p.get("code_verifier") ?? "")
          .digest("base64url");
        if (challenge !== grant.challenge)
          return json(400, {
            error: "invalid_grant",
            error_description: "PKCE",
          });
        const idToken = await new SignJWT({
          ...grant.claims,
          nonce: grant.nonce,
        })
          .setProtectedHeader({ alg: "RS256", kid: "k1" })
          .setIssuer(options.tokenIssuer ?? issuer)
          .setAudience(clientId)
          .setIssuedAt()
          .setExpirationTime("1h")
          .sign(privateKey);
        json(200, {
          token_type: "Bearer",
          id_token: idToken,
          access_token: "x",
        });
      });
      return;
    }
    json(404, { error: "not_found" });
  });
  await new Promise<void>((r) => server.listen(options.port ?? 0, "127.0.0.1", r));
  issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}/tenant-1/v2.0`;

  function issue(authorizeUrl: string, who: Who) {
    const q = new URL(authorizeUrl).searchParams;
    if (
      q.get("client_id") !== clientId ||
      q.get("code_challenge_method") !== "S256"
    )
      throw new Error("bad authorize request");
    const code = randomBytes(12).toString("hex");
    codes.set(code, {
      claims: who,
      nonce: q.get("nonce")!,
      challenge: q.get("code_challenge")!,
      redirectUri: q.get("redirect_uri")!,
    });
    return `code=${code}&state=${q.get("state")}`;
  }

  return {
    issuer,
    clientId,
    clientSecret,
    authorize: issue,
    close: () => new Promise((r) => server.close(() => r())),
  };
}
