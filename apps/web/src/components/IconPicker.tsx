import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ImagePlus, Shuffle, SmilePlus, X } from "lucide-react";
import {
  CUSTOM_ICON_PREFIX,
  currentLocale,
  emojiGroups,
  emojiList,
  parseRecentIcons,
  randomEmoji,
  rememberIcon,
  searchEmojis,
  t,
  type CustomIcon,
  type EmojiEntry,
  type Locale,
} from "@nibloft/shared";
import { api } from "../lib/api";
import { uploadCustomIcon } from "../lib/custom-icons";
import { pageIcon } from "../lib/icons";
import { code } from "../lib/screens";
import { Popover } from "../database/Popover";
import { ImageUploadError, useImageUpload } from "./ImageUpload";
import { LoadFailed, usePart } from "./LazyPart";
import { ErrorText } from "./ui";

const RECENT_KEY = "nibloft-recent-icons";

/** Names and keywords of emojis in each language (loaded on demand, one file per language). */
const emojiData = (load: () => Promise<{ default: EmojiEntry[] }>) => code(load);
const EMOJI_DATA: Record<Locale, ReturnType<typeof emojiData>> = {
  en: emojiData(() => import("emojibase-data/en/compact.json")),
  fr: emojiData(() => import("emojibase-data/fr/compact.json")),
  de: emojiData(() => import("emojibase-data/de/compact.json")),
  es: emojiData(() => import("emojibase-data/es/compact.json")),
  it: emojiData(() => import("emojibase-data/it/compact.json")),
};

/** Every emoji with its name and keywords in the interface language, loaded the first time the picker opens. */
function useEmojis() {
  const { module, ...load } = usePart(EMOJI_DATA[currentLocale()]);
  const data = useMemo(() => module && emojiList(module.default), [module]);
  return { data, ...load };
}

function readRecent(): string[] {
  try {
    return parseRecentIcons(JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]"));
  } catch {
    return [];
  }
}

export function remember(icon: string) {
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(rememberIcon(readRecent(), icon)));
  } catch {
    // Private browsing: nothing kept.
  }
}

export function IconPicker({
  icon,
  editable,
  onChange,
  compact,
  beside = false,
}: {
  icon: string | null;
  editable: boolean;
  onChange: (icon: string | null) => void;
  compact?: ReactNode;
  /** On the line of the page's title, as large as its letters. */
  beside?: boolean;
}) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  if (!editable && !icon && !compact) return null;
  return (
    <div className={compact || beside ? "shrink-0" : "mb-2"}>
      {compact && !editable ? (
        <span className="grid size-8 place-items-center text-lg">{pageIcon(icon) ?? compact}</span>
      ) : compact ? (
        <button
          type="button"
          className="grid size-8 place-items-center rounded text-lg hover:bg-neutral-100 focus-visible:ring-2 focus-visible:ring-blue-500 dark:hover:bg-neutral-800"
          aria-label={t(icon ? "icon.change" : "icon.add")}
          onClick={(e) => setAnchor(anchor ? null : e.currentTarget)}
        >
          {pageIcon(icon) ?? compact}
        </button>
      ) : icon ? (
        <button
          disabled={!editable}
          onClick={(e) => setAnchor(anchor ? null : e.currentTarget)}
          aria-label={t("icon.change")}
          className={`rounded-lg ${beside ? "text-[1em] leading-[inherit]" : "p-1 text-5xl leading-none"} hover:bg-neutral-100 disabled:hover:bg-transparent dark:hover:bg-neutral-800`}
        >
          {pageIcon(icon)}
        </button>
      ) : (
        <button
          data-print-hide
          onClick={(e) => setAnchor(anchor ? null : e.currentTarget)}
          className="flex items-center gap-1 rounded px-2 py-1 text-sm text-neutral-400 hover:bg-neutral-100 dark:hover:bg-neutral-800"
        >
          <SmilePlus size={16} /> {t("icon.add")}
        </button>
      )}
      {anchor && (
        <IconPanel
          anchor={anchor}
          hasIcon={!!icon}
          onClose={() => setAnchor(null)}
          onPick={(i) => {
            if (i) remember(i);
            onChange(i);
            setAnchor(null);
          }}
        />
      )}
    </div>
  );
}

export function IconPanel({
  anchor,
  hasIcon,
  onClose,
  onPick,
}: {
  anchor: HTMLElement;
  hasIcon: boolean;
  onClose: () => void;
  onPick: (icon: string | null) => void;
}) {
  const [tab, setTab] = useState<"emoji" | "custom">("emoji");
  const tabClass = (on: boolean) =>
    `rounded px-2 py-1 text-sm ${on ? "bg-neutral-100 font-medium dark:bg-neutral-800" : "text-neutral-500 hover:bg-neutral-100 dark:hover:bg-neutral-800"}`;
  return (
    <Popover anchor={anchor} onClose={onClose} width={360}>
      <div data-icon-picker>
        <div className="mb-1 flex items-center gap-1 border-b border-neutral-200 px-1 pb-1 dark:border-neutral-800">
          <button type="button" className={tabClass(tab === "emoji")} onClick={() => setTab("emoji")}>
            {t("icon.emoji")}
          </button>
          <button type="button" className={tabClass(tab === "custom")} onClick={() => setTab("custom")}>
            {t("icon.customTab")}
          </button>
          {hasIcon && (
            <button
              type="button"
              className="ml-auto rounded px-2 py-1 text-sm text-neutral-500 hover:bg-neutral-100 dark:hover:bg-neutral-800"
              onClick={() => onPick(null)}
            >
              {t("icon.remove")}
            </button>
          )}
        </div>
        {tab === "emoji" ? <EmojiTab onPick={onPick} /> : <CustomTab onPick={onPick} />}
      </div>
    </Popover>
  );
}

const cell = "flex h-8 w-8 items-center justify-center rounded text-2xl leading-none hover:bg-neutral-100 dark:hover:bg-neutral-800";

function EmojiTab({ onPick }: { onPick: (icon: string) => void }) {
  const emojis = useEmojis();
  const [query, setQuery] = useState("");
  const box = useRef<HTMLInputElement>(null);
  useEffect(() => box.current?.focus(), []);
  const recent = useMemo(() => readRecent(), []);
  const found = useMemo(() => (emojis.data ? searchEmojis(emojis.data, query) : null), [query, emojis.data]);
  const grid = (list: { unicode: string; label: string }[]) => (
    <div className="grid grid-cols-10 gap-0.5">
      {list.map((e) => (
        <button key={e.unicode} type="button" className={cell} title={e.label} onClick={() => onPick(e.unicode)}>
          {e.unicode}
        </button>
      ))}
    </div>
  );
  const heading = (text: string) => <p className="sticky top-0 bg-white px-1 pt-2 pb-1 text-xs font-medium text-neutral-500 dark:bg-neutral-900">{text}</p>;

  return (
    <div>
      <div className="flex gap-1 px-1">
        <input
          ref={box}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t("icon.search")}
          aria-label={t("icon.search")}
          className="min-w-0 flex-1 rounded-md border border-neutral-300 bg-white px-2 py-1 text-sm outline-none focus:border-blue-500 dark:border-neutral-700 dark:bg-neutral-900"
        />
        <button
          type="button"
          title={t("icon.random")}
          aria-label={t("icon.random")}
          disabled={!emojis.data}
          className="rounded-md border border-neutral-300 px-2 text-neutral-500 hover:bg-neutral-100 dark:border-neutral-700 dark:hover:bg-neutral-800"
          onClick={() => {
            const emoji = emojis.data && randomEmoji(emojis.data);
            if (emoji) onPick(emoji.unicode);
          }}
        >
          <Shuffle size={14} />
        </button>
      </div>
      <div className="mt-1 h-72 overflow-y-auto px-1" data-emoji-grid>
        {emojis.failure ? (
          <LoadFailed failure={emojis.failure} trying={emojis.trying} onRetry={emojis.retry} />
        ) : !emojis.data ? (
          <p className="p-2 text-sm text-neutral-500">{t("common.loading")}</p>
        ) : found ? (
          found.length ? (
            grid(found)
          ) : (
            <p className="p-2 text-sm text-neutral-500">{t("icon.noEmoji")}</p>
          )
        ) : (
          <>
            {recent.length > 0 && (
              <>
                {heading(t("icon.recent"))}
                <div className="grid grid-cols-10 gap-0.5">
                  {recent.map((i) => (
                    <button key={i} type="button" className={cell} onClick={() => onPick(i)}>
                      {pageIcon(i)}
                    </button>
                  ))}
                </div>
              </>
            )}
            {emojiGroups(emojis.data).map(({ group, emojis: list }) => (
              <div key={group}>
                {heading(t(`icon.group.${group}`))}
                {grid(list)}
              </div>
            ))}
          </>
        )}
      </div>
    </div>
  );
}

/** Images uploaded by people on this server, and a button to add one. */
function CustomTab({ onPick }: { onPick: (icon: string) => void }) {
  const qc = useQueryClient();
  const icons = useQuery({ queryKey: ["custom-icons"], queryFn: async () => (await api<{ icons: CustomIcon[] }>("/icons")).icons });
  const [removeError, setRemoveError] = useState<unknown>(null);
  const file = useRef<HTMLInputElement>(null);
  const image = useImageUpload(async (chosen, retry) => {
    const icon = await uploadCustomIcon(chosen, retry);
    await qc.invalidateQueries({ queryKey: ["custom-icons"] });
    onPick(CUSTOM_ICON_PREFIX + icon.id);
  });

  async function remove(icon: CustomIcon) {
    if (!confirm(t("icon.confirmDelete", { name: icon.name }))) return;
    setRemoveError(null);
    await api(`/icons/${icon.id}`, { method: "DELETE" }).catch(setRemoveError);
    await qc.invalidateQueries({ queryKey: ["custom-icons"] });
  }

  return (
    <div className="px-1">
      <input
        ref={file}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        className="hidden"
        onChange={(e) => {
          const chosen = e.currentTarget.files?.[0];
          // The same image can be chosen again.
          e.currentTarget.value = "";
          if (chosen) void image.upload(chosen);
        }}
      />
      <button
        type="button"
        disabled={image.busy}
        onClick={() => file.current?.click()}
        className="flex w-full items-center justify-center gap-2 rounded-md border border-dashed border-neutral-300 px-2 py-2 text-sm text-neutral-600 hover:bg-neutral-50 dark:border-neutral-700 dark:text-neutral-300 dark:hover:bg-neutral-800"
      >
        <ImagePlus size={15} /> {image.busy ? t("common.loading") : t("icon.upload")}
      </button>
      <p className="mt-1 text-xs text-neutral-500">{t("icon.uploadHelp")}</p>
      <ImageUploadError {...image} />
      <ErrorText error={removeError} />
      <div className="mt-2 grid max-h-60 grid-cols-8 gap-1 overflow-y-auto" data-custom-icons>
        {(icons.data ?? []).map((i) => (
          <div key={i.id} className="group relative">
            <button type="button" className={`${cell} w-full`} title={i.name} onClick={() => onPick(CUSTOM_ICON_PREFIX + i.id)}>
              <img src={i.url} alt={i.name} className="h-7 w-7 rounded-[3px] object-contain" />
            </button>
            {i.canDelete && (
              <button
                type="button"
                title={t("icon.delete")}
                aria-label={t("icon.delete")}
                onClick={() => void remove(i)}
                className="absolute -top-1 -right-1 hidden h-4 w-4 items-center justify-center rounded-full bg-neutral-700 text-white group-hover:flex"
              >
                <X size={10} />
              </button>
            )}
          </div>
        ))}
      </div>
      {icons.data?.length === 0 && <p className="py-2 text-sm text-neutral-500">{t("icon.noCustom")}</p>}
    </div>
  );
}
