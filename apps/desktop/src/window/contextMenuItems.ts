// What the right-click menu shows, from what was clicked. `contextMenu.ts` turns it into a native menu.

import type { ContextMenuParams } from "electron";

import { isExternalUrl } from "../origins.js";
import type { MainStrings } from "../i18n/main.js";

export type ContextAction =
  | { type: "replaceMisspelling"; word: string }
  | { type: "addToDictionary"; word: string }
  | { type: "openLink"; url: string }
  | { type: "copyLink"; url: string }
  | { type: "copyImage"; x: number; y: number }
  | { type: "saveImage"; url: string }
  | { type: "inspect"; x: number; y: number };

export type ContextItem =
  | { kind: "separator" }
  | { kind: "role"; role: "cut" | "copy" | "paste" | "selectAll"; label: string; enabled: boolean }
  | { kind: "action"; label: string; action: ContextAction | null };

type Params = Pick<
  ContextMenuParams,
  | "x"
  | "y"
  | "linkURL"
  | "srcURL"
  | "mediaType"
  | "hasImageContents"
  | "isEditable"
  | "selectionText"
  | "misspelledWord"
  | "dictionarySuggestions"
  | "editFlags"
>;

/** Groups, in this order, each shown only when it applies: spelling, link, image, editing or copying, inspecting. */
export function contextMenuItems(params: Params, strings: MainStrings, isDev: boolean): ContextItem[] {
  const groups: ContextItem[][] = [];

  if (params.isEditable && params.misspelledWord) {
    const suggestions: ContextItem[] = params.dictionarySuggestions
      .slice(0, 5)
      .map((word) => ({ kind: "action", label: word, action: { type: "replaceMisspelling", word } }));
    if (suggestions.length === 0) suggestions.push({ kind: "action", label: strings.noSuggestions, action: null });
    suggestions.push({ kind: "action", label: strings.addToDictionary, action: { type: "addToDictionary", word: params.misspelledWord } });
    groups.push(suggestions);
  }

  if (params.linkURL && isExternalUrl(params.linkURL)) {
    const link: ContextItem[] = [];
    if (!params.linkURL.startsWith("mailto:")) link.push({ kind: "action", label: strings.openLink, action: { type: "openLink", url: params.linkURL } });
    link.push({ kind: "action", label: strings.copyLink, action: { type: "copyLink", url: params.linkURL.replace(/^mailto:/, "") } });
    groups.push(link);
  }

  if (params.mediaType === "image" && params.hasImageContents) {
    const image: ContextItem[] = [{ kind: "action", label: strings.copyImage, action: { type: "copyImage", x: params.x, y: params.y } }];
    if (params.srcURL) image.push({ kind: "action", label: strings.saveImageAs, action: { type: "saveImage", url: params.srcURL } });
    groups.push(image);
  }

  if (params.isEditable) {
    groups.push([
      { kind: "role", role: "cut", label: strings.cut, enabled: params.editFlags.canCut },
      { kind: "role", role: "copy", label: strings.copy, enabled: params.editFlags.canCopy },
      { kind: "role", role: "paste", label: strings.paste, enabled: params.editFlags.canPaste },
      { kind: "role", role: "selectAll", label: strings.selectAll, enabled: params.editFlags.canSelectAll },
    ]);
  } else if (params.selectionText.trim()) {
    groups.push([{ kind: "role", role: "copy", label: strings.copy, enabled: params.editFlags.canCopy }]);
  }

  if (isDev) groups.push([{ kind: "action", label: strings.inspect, action: { type: "inspect", x: params.x, y: params.y } }]);

  return groups.flatMap((group, i) => (i === 0 ? group : [{ kind: "separator" } as const, ...group]));
}
