export const FEEDBACK_PATH = "/api/feedback/v1";

export interface FeedbackConfig {
  upstream: string;
  bridgeSecret: string;
  identitySecret: string;
  landingOrigin: string | null;
  webhookSecret: string | null;
  ticketKey: string | null;
}

function origin(value: string): string {
  const url = new URL(value);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(local && url.protocol === "http:")) ||
    url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Native feedback requires an exact HTTPS origin, or an HTTP loopback origin for development.");
  }
  return url.origin;
}

export function feedbackFromEnv(env: NodeJS.ProcessEnv): FeedbackConfig | undefined {
  if (env.FEEDBACK_ENABLED !== "true") return undefined;
  const bridgeSecret = env.FEEDBACK_BRIDGE_SECRET;
  const identitySecret = env.FEEDBACK_IDENTITY_SECRET;
  if (!env.FEEDBACK_QUACKBACK_ORIGIN || !bridgeSecret || bridgeSecret.length < 32 ||
    !identitySecret || identitySecret.length < 32 || bridgeSecret === identitySecret) {
    throw new Error("Native feedback requires FEEDBACK_QUACKBACK_ORIGIN and separate bridge and identity secrets of at least 32 characters.");
  }
  return {
    upstream: origin(env.FEEDBACK_QUACKBACK_ORIGIN),
    bridgeSecret,
    identitySecret,
    landingOrigin: env.FEEDBACK_LANDING_ORIGIN ? origin(env.FEEDBACK_LANDING_ORIGIN) : null,
    webhookSecret: env.FEEDBACK_WEBHOOK_SECRET || null,
    ticketKey: env.FEEDBACK_TICKET_KEY || null,
  };
}
