// Yjs uses lib0's getRandomValues. Its legacy React Native export depends on
// isomorphic-webcrypto, which expects obsolete Expo modules.
export { getRandomValues } from "expo-crypto";
export const subtle = globalThis.crypto?.subtle;
