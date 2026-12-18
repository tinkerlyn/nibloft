// The page the browser shows at the end of a sign-in through it, served by the app's listener on 127.0.0.1
// (`browserSignIn.ts`): static, in the system's language, with no script and nothing loaded from anywhere.

import { createHash } from "node:crypto";

import { format } from "../i18n/language.js";
import type { MainStrings } from "../i18n/main.js";

export type SignInPageKind = "done" | "cancelled" | "failed";

const STYLE =
  "body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font:16px/1.5 system-ui,-apple-system,'Segoe UI',sans-serif;background:#fafafa;color:#171717}" +
  "main{max-width:26rem;padding:2rem;text-align:center}h1{font-size:1.25rem;margin:0 0 .5rem}p{margin:0;color:#525252}" +
  "@media (prefers-color-scheme:dark){body{background:#0a0a0a;color:#f5f5f5}p{color:#a3a3a3}}";

const STYLE_HASH = createHash("sha256").update(STYLE).digest("base64");

/** Headers of every answer of the listener: nothing cached, no referrer passed on, no type guessing, nothing but the style. */
export const LISTENER_HEADERS: Readonly<Record<string, string>> = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": `default-src 'none'; style-src 'sha256-${STYLE_HASH}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  "X-Frame-Options": "DENY",
};

const escape = (text: string) => text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

export function signInPage(kind: SignInPageKind, strings: MainStrings, appName: string, lang: string): string {
  const [title, detail] =
    kind === "done"
      ? [strings.signInDoneTitle, strings.signInDoneDetail]
      : kind === "cancelled"
        ? [strings.signInCancelledTitle, strings.signInCancelledDetail]
        : [strings.signInFailedTitle, strings.signInFailedDetail];
  const heading = escape(format(title, { app: appName }));
  return (
    `<!doctype html><html lang="${escape(lang)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta name="referrer" content="no-referrer"><title>${heading}</title><style>${STYLE}</style></head>` +
    `<body><main><h1>${heading}</h1><p>${escape(format(detail, { app: appName }))}</p></main></body></html>`
  );
}
