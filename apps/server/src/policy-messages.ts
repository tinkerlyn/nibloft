import { t, type MessageKey } from "@nibloft/shared";

/** For policy failures disclosed to an authorized caller. Public lookups use their ordinary not-found messages. */
export const POLICY_MESSAGE_KEYS = {
  policy_revision_conflict: "policy.revisionConflict",
  storage_limit: "policy.storageLimit",
  team_member_limit: "policy.teamMemberLimit",
  public_links_off: "policy.publicLinksOff",
  public_forms_off: "policy.publicFormsOff",
  guests_off: "policy.guestsOff",
  plugins_off: "policy.pluginsOff",
  api_off: "policy.apiOff",
  mcp_off: "policy.mcpOff",
  ai_off: "policy.aiOff",
  too_many_requests: "policy.rateLimited",
  daily_limit: "policy.dailyLimit",
} as const satisfies Record<string, MessageKey>;

export type PolicyErrorCode = keyof typeof POLICY_MESSAGE_KEYS;

export function policyMessage(code: PolicyErrorCode): string {
  return t(POLICY_MESSAGE_KEYS[code]);
}
