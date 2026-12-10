export const customSchemeSetting: "EXPO_PUBLIC_NIBLOFT_ALLOW_CUSTOM_SCHEME";
export function checkReleaseAuth(env: Record<string, string | undefined>, allowFreeTeam?: boolean): "true" | "false";
export function checkReleaseProjectAuth(projectRoot: string): "true" | "false";
