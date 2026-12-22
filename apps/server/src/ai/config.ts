export interface AiProviderConfig {
  origin: string;
  credential: string;
}

export function aiProviderFromEnv(env: NodeJS.ProcessEnv): AiProviderConfig | undefined {
  const origin = env.AI_PROVIDER_ORIGIN?.trim();
  const credential = env.AI_PROVIDER_CREDENTIAL;
  if (!origin && !credential) return;
  const url = origin && /^https:\/\/[^\s/?#@\\]+\/?$/.test(origin) ? URL.parse(origin) : null;
  if (!url || !credential || !/^[\x21-\x7e]{1,2048}$/.test(credential)) {
    throw new Error("Set AI_PROVIDER_ORIGIN to an HTTPS origin and AI_PROVIDER_CREDENTIAL to a nonempty bearer credential.");
  }
  return { origin: url.origin, credential };
}
