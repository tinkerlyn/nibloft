import { useLayoutEffect, useRef, useState } from "react";
import { View } from "react-native";
import { SearchField, type SearchFieldHandle } from "../../modules/controls";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { Choices, SettingsButton, SettingsGroup, SettingsText } from "../account/preferences/SettingsUI";
import { SettingsList } from "../design/SettingsList";
import { Sheet } from "../design/Sheet";
import { space } from "../design/tokens";
import { fold } from "../search/text";
import type { GalleryPlacement, GallerySnapshot, GalleryStatus } from "./creation";
import type { SyncEngine } from "../sync";
import { builtins } from "./builtins.generated";

const categories = ["all", "work", "personal"] as const;
type Category = (typeof categories)[number];

type Creation = {
  snapshot: GallerySnapshot;
  enabled: boolean;
  engine: Pick<SyncEngine, "queueGallery" | "dismissGallery" | "reviewGallery">;
  send(): void;
  newId(): string;
  open(id: string): void;
};

function statusMessage({ state, reason, openId }: GalleryStatus) {
  if (openId) return "mobileGallery.created";
  if (state === "applied") return "mobileGallery.awaitingCatalog";
  if (reason === "clock_skew") return "mobileAccount.checkClock";
  if (state === "queued") return "mobileDiscussion.queued";
  if (state === "sent") return "mobileCapture.dispatching";
  if (reason === "no_permission") return "gallery.unavailable";
  if (reason === "definition_edited" || reason === "gallery_unavailable") return "mobileGallery.changed";
  return "mobileGallery.unconfirmed";
}

type GalleryProps = {
  close(): void;
  creation?: Creation;
  placement?: GalleryPlacement & { parentTitle?: string };
};

export function TemplateGallery({ close, creation, placement }: GalleryProps) {
  const { locale } = useAccountPresentation();
  const snapshot = creation?.snapshot;
  // Reviewing a receipt replaces the inner sheet. Keep the open action bound to the outer destination.
  const scope = JSON.stringify([locale, creation?.enabled, snapshot?.session, snapshot?.generation, placement?.workspaceId, placement?.parentId]);
  const current = useRef<string | null>(null);
  useLayoutEffect(() => {
    current.current = scope;
    return () => { current.current = null; };
  }, [scope]);
  async function openConfirmed(commandId: string, pageId: string) {
    const active = () => current.current === scope;
    if (!creation?.enabled || !active()) return;
    await creation.engine.reviewGallery(commandId, pageId, active);
    if (active()) creation.open(pageId);
  }
  const key = JSON.stringify([scope, snapshot?.spaces.map(({ id }) => id), snapshot?.status?.command.id]);
  return <GallerySheet key={key} close={close} creation={creation} placement={placement} openConfirmed={openConfirmed} />;
}

function GallerySheet({ close, creation, placement, openConfirmed }: GalleryProps & { openConfirmed(id: string, pageId: string): Promise<void> }) {
  const { scheme, locale, t } = useAccountPresentation();
  const search = useRef<SearchFieldHandle>(null);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<Category>("all");
  const [selected, select] = useState<string>();
  const [workspaceId, choose] = useState<string>();
  const [failure, setFailure] = useState<"mobileSidebar.editFailed" | "mobileSpaces.readFailed" | "gallery.unavailable">();
  const [busy, setBusy] = useState(false);
  const locked = useRef(false);
  const current = useRef<{ selected?: string; workspaceId?: string } | null>(null);
  useLayoutEffect(() => {
    current.current = { selected, workspaceId };
    return () => {
      current.current = null;
    };
  }, [selected, workspaceId]);
  const active = () => !!current.current && current.current.selected === selected && current.current.workspaceId === workspaceId;
  async function run(action: () => Promise<void>, message: NonNullable<typeof failure>) {
    if (locked.current || !active()) return;
    locked.current = true;
    setBusy(true);
    setFailure(undefined);
    try {
      await action();
    } catch {
      if (active()) setFailure(message);
    } finally {
      locked.current = false;
      if (active()) setBusy(false);
    }
  }

  const status = creation?.snapshot.status;
  const openId = status?.openId;
  const spaces = creation?.snapshot.spaces ?? [];
  const card = builtins[locale].find((item) => item.id === selected);
  const spaceChoice = spaces.find((space) => space.id === (placement?.workspaceId ?? workspaceId));
  if (creation?.enabled && !status && card) {
    return (
      <Sheet
        scheme={scheme}
        title={card.name}
        cancelLabel={t("common.cancel")}
        onCancel={() => {
          if (busy) return;
          select(undefined);
          choose(undefined);
          setFailure(undefined);
        }}
        primary={{
          label: t("common.create"),
          enabled: !!spaceChoice && !busy,
          onPress: () => {
            if (!spaceChoice) return;
            void run(async () => {
              const id = creation.newId().toLowerCase();
              await creation.engine.queueGallery(
                {
                  templateId: card.id,
                  locale,
                  workspaceId: spaceChoice.id,
                  parentId: placement?.parentId ?? undefined,
                  id,
                },
                creation.snapshot,
                active,
              );
              if (active()) creation.open(id);
              creation.send();
            }, "mobileSidebar.editFailed");
          },
        }}
        grouped
      >
        <SettingsList>
          <SettingsGroup title={t(placement ? "gallery.createIn" : "gallery.choose")} footer={t("mobileGallery.confirm")}>
            {placement && spaceChoice && <SettingsText>{[spaceChoice.name, placement.parentTitle].filter(Boolean).join(" › ")}</SettingsText>}
            {!placement && spaces.map((space) => (
              <SettingsButton
                key={space.id}
                label={space.name}
                accessibilityLabel={space.name}
                checked={space.id === workspaceId}
                disabled={busy}
                onPress={() => choose(space.id)}
              />
            ))}
          </SettingsGroup>
          {failure && <SettingsText>{t(failure)}</SettingsText>}
        </SettingsList>
      </Sheet>
    );
  }
  const reviewLabel =
    status?.state === "not_sent" && status.reason === "clock_skew"
      ? t("gallery.startOver")
      : t(status?.openId ? "mobileGallery.dismiss" : "mobileGallery.reviewed");
  const intent = status?.command.payload;
  const pendingName = intent && builtins[intent.locale]?.find((item) => item.id === intent.templateId)?.name;
  const destination = spaces.find((item) => item.id === intent?.workspaceId);
  const terms = fold(query).trim().split(/\s+/);
  const cards = builtins[locale]
    // Describe the budget without promising a chart renderer on iPad.
    .map((card) => (card.id === "builtin:budget" ? { ...card, description: t("mobileGallery.budget") } : card))
    .filter((card) => {
      if (category !== "all" && card.category !== category) return false;
      const text = fold([card.name, card.description, ...card.contents.map(({ title }) => title)].join(" "));
      return terms.every((term) => text.includes(term));
    });

  return (
    <Sheet scheme={scheme} title={t("gallery.title")} leading="close" cancelLabel={t("common.close")} onCancel={close} detents="large" grouped>
      <SettingsList>
        {creation && status && intent && (
          <SettingsGroup title={pendingName ?? t("gallery.title")}>
            <SettingsText>{[destination?.name ?? t("gallery.stale"), intent.anchorDate].join(" · ")}</SettingsText>
            <SettingsText>{t(statusMessage(status))}</SettingsText>
            {status.reason === "no_permission" && <SettingsText kind="detail">{t("mobileGallery.unconfirmed")}</SettingsText>}
            {openId && creation.enabled && (
              <SettingsButton
                label={t("common.open")}
                accessibilityLabel={t("common.open")}
                disabled={busy}
                onPress={() =>
                  void run(() => openConfirmed(status.command.id, openId), "gallery.unavailable")
                }
              />
            )}
            {(status.state === "not_sent" || status.state === "applied") && (
              <SettingsButton
                label={reviewLabel}
                accessibilityLabel={reviewLabel}
                disabled={busy}
                onPress={() => void run(() => creation.engine.dismissGallery(status.command.id, active), "mobileSpaces.readFailed")}
              />
            )}
            {failure && <SettingsText>{t(failure)}</SettingsText>}
          </SettingsGroup>
        )}
        <SettingsGroup title={t("gallery.badge_builtin")}>
          <SearchField
            ref={search}
            placeholder={t("gallery.search")}
            value={query}
            onChangeText={setQuery}
            onSubmit={() => void search.current?.blur()}
            onKeyCommand={(command) => {
              if (command === "close") close();
            }}
          />
          <Choices<Category>
            segmented
            hideLabel
            label={t("gallery.filters")}
            choices={categories.map((value) => ({ value, label: t(`gallery.filter_${value}`) }))}
            value={category}
            onChange={setCategory}
          />
        </SettingsGroup>
        {!cards.length && <SettingsText>{t("gallery.noResults")}</SettingsText>}
        {cards.map((card) => (
          <SettingsGroup key={card.id}>
            <View style={{ gap: space[1] }}>
              <View accessible accessibilityRole="header" accessibilityLabel={card.name}>
                <SettingsText kind="header">{[card.icon, card.name].join(" ")}</SettingsText>
              </View>
              {card.category && <SettingsText kind="detail">{t(`gallery.filter_${card.category}`)}</SettingsText>}
              <SettingsText>{card.description}</SettingsText>
            </View>
            <SettingsText kind="detail">{t("gallery.contents")}</SettingsText>
            {card.contents.map(({ kind, title, icon, rows }, index) => {
              const detail = kind === "database" ? `${t("gallery.database")} · ${t("gallery.rows", { count: rows ?? 0 })}` : t("gallery.page");
              return (
                <View key={index} accessible accessibilityLabel={`${title}, ${detail}`}>
                  <SettingsText>{[icon, title].join(" ")}</SettingsText>
                  <SettingsText kind="detail">{detail}</SettingsText>
                </View>
              );
            })}
            {creation?.enabled && !status && (placement ? !!spaceChoice : spaces.length > 0) && (
              <SettingsButton label={t("gallery.use")} accessibilityLabel={[t("gallery.use"), card.name].join(", ")} onPress={() => select(card.id)} />
            )}
          </SettingsGroup>
        ))}
      </SettingsList>
    </Sheet>
  );
}
