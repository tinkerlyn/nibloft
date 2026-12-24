export interface AiProviderConfig {
  origin: string;
  credential: string;
  /** Sends the built-in Assistant through this provider too, instead of its own address, key and model. */
  assistant: boolean;
}

export function aiProviderFromEnv(env: NodeJS.ProcessEnv): AiProviderConfig | undefined {
  const origin = env.AI_PROVIDER_ORIGIN?.trim();
  const credential = env.AI_PROVIDER_CREDENTIAL;
  const assistant = env.AI_PROVIDER_ASSISTANT?.trim() || "false";
  if (assistant !== "true" && assistant !== "false") throw new Error("AI_PROVIDER_ASSISTANT must be true or false.");
  if (!origin && !credential) {
    // Starting anyway would leave the Assistant on settings the operator meant to replace.
    if (assistant === "true") throw new Error("AI_PROVIDER_ASSISTANT needs AI_PROVIDER_ORIGIN and AI_PROVIDER_CREDENTIAL.");
    return;
  }
  const url = origin && /^https:\/\/[^\s/?#@\\]+\/?$/.test(origin) ? URL.parse(origin) : null;
  if (!url || !credential || !/^[\x21-\x7e]{1,2048}$/.test(credential)) {
    throw new Error("Set AI_PROVIDER_ORIGIN to an HTTPS origin and AI_PROVIDER_CREDENTIAL to a nonempty bearer credential.");
  }
  return { origin: url.origin, credential, assistant: assistant === "true" };
}
