import type { MobileDiscovery } from "../reuse/contracts";

export type ConnectedInstance = Pick<MobileDiscovery, "issuer" | "sourceCodeUrl">;

function publicLink(value: unknown): string | undefined {
  if (typeof value !== "string" || !/^https?:\/\/[^\s/?#@\\]+(?:[/?#][^\s\\]*)?$/i.test(value)) return;
  try {
    new URL(value);
    return value;
  } catch {
    // Invalid source metadata cannot be opened.
  }
}

export function sourceLinks(app: unknown, instance?: ConnectedInstance) {
  const serverUrl = publicLink(instance?.sourceCodeUrl);
  return {
    app: publicLink(app),
    server: instance && serverUrl ? { address: instance.issuer, url: serverUrl } : undefined,
  };
}

interface Notice {
  file: string;
  text: string;
}

export interface ComponentNotice {
  kind: string;
  name: string;
  version: string;
  licence: string;
  declaredLicence: string;
  source: string;
  artifact?: string;
  origin?: string;
  copyright?: string;
  notices: Notice[];
}

export function parseNotices(text: string): { app: { source: string }; components: ComponentNotice[] } {
  const bundle = JSON.parse(text);
  if (bundle?.schemaVersion !== 1 || typeof bundle.app?.source !== "string" || !Array.isArray(bundle.components)) {
    throw new Error("Invalid bundled notices");
  }
  return bundle;
}

export const noticeKey = ({ kind, name, version }: ComponentNotice) => JSON.stringify([kind, name, version]);

export function noticeSections(components: ComponentNotice[]) {
  const sections = new Map<string, ComponentNotice[]>();
  for (const component of components) {
    const kind = ["npm", "pod", "workspace"].includes(component.kind) ? component.kind : "other";
    const group = sections.get(kind);
    if (group) group.push(component);
    else sections.set(kind, [component]);
  }
  return Array.from(sections, ([key, data]) => ({ key, data }));
}
