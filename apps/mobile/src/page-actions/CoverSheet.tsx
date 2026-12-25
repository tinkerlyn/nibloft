import { useEffect, useRef, useState } from "react";
import { Image, Pressable, StyleSheet, Text, View } from "react-native";
import { SearchField } from "../../modules/controls";
import { Choices } from "../account/preferences/SettingsUI";
import { COVER_GRADIENTS, COVER_SOURCE_NAMES, type CoverSource } from "../reuse/covers";
import { Sheet } from "../design/Sheet";
import { SettingsRow, SettingsSection } from "../design/SettingsList";
import { isStorageLimit, storedStorageLimitKey } from "../policy/storage-limit";
import { colors, hitTarget, radius, space, typography, type Scheme } from "../design/tokens";
import type { Translate } from "../sidebar/model";
import type { LifecycleResult } from "./edits";
import { CoverOverServerLimit, coverFailure, coverLimitMegabytes, type coverGallery } from "./covers";
import { lifecycleMessages } from "./model";

type Gallery = ReturnType<typeof coverGallery>;
type Search = { source: CoverSource; query: string; page: number };
type Photo = Awaited<ReturnType<Gallery["search"]>>["photos"][number];

type Props = {
  t: Translate;
  scheme: Scheme;
  online: boolean;
  canUpload: boolean;
  gallery?: Gallery;
  setCover: (cover: string | null) => Promise<LifecycleResult>;
  choosePhoto: (source: CoverSource, id: string, thumb: string) => Promise<LifecycleResult>;
  pickUpload: () => Promise<LifecycleResult | undefined>;
  close: () => void;
};

export function CoverSheet({ t, scheme, online, canUpload, gallery, setCover, choosePhoto, pickUpload, close }: Props) {
  const [sources, setSources] = useState<CoverSource[]>([]);
  const [source, setSource] = useState<CoverSource>();
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState<Search>();
  const [photos, setPhotos] = useState<Photo[]>([]);
  const [more, setMore] = useState(false);
  const [message, setMessage] = useState<Parameters<Translate>[0]>();
  const [messageValues, setMessageValues] = useState<Parameters<Translate>[1]>();
  const [busy, setBusy] = useState(false);
  const editing = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (!online || !gallery) return;
    const controller = new AbortController();
    void gallery.sources(controller.signal).then(
      (next) => {
        if (controller.signal.aborted) return;
        setSources(next);
        setSource((previous) => (previous && next.includes(previous) ? previous : next[0]));
      },
      () => undefined,
    );
    return () => controller.abort();
  }, [online, gallery]);
  useEffect(() => {
    if (!online || !gallery || !search) return;
    const controller = new AbortController();
    void gallery.search(search.source, search.query, search.page, controller.signal).then(
      (result) => {
        if (controller.signal.aborted) return;
        setPhotos((previous) => (search.page === 1 ? result.photos : [...previous, ...result.photos]));
        setMore(result.more);
        if (!result.photos.length && search.page === 1) setMessage("cover.noResults");
      },
      () => {
        if (!controller.signal.aborted) setMessage("cover.searchFailed");
      },
    );
    return () => controller.abort();
  }, [online, gallery, search]);

  async function save(change: () => Promise<LifecycleResult | undefined>) {
    if (editing.current) return;
    editing.current = true;
    setBusy(true);
    setMessage(undefined);
    setMessageValues(undefined);
    try {
      const result = await change();
      if (!mounted.current) return;
      if (result === "queued" || result === "unchanged") close();
      else if (result) setMessage(lifecycleMessages[result]);
    } catch (error) {
      if (!mounted.current) return;
      if (error instanceof CoverOverServerLimit) {
        setMessage("mobilePageActions.coverTooLargeLimit");
        setMessageValues({ max: coverLimitMegabytes(error.maxBytes) });
        return;
      }
      const failure = coverFailure(error);
      setMessage(
        isStorageLimit(failure)
          ? storedStorageLimitKey(failure)
          : failure === "cover_storage_limit"
            ? "mobilePageActions.coverStorageLimit"
            : failure === "cover_too_large"
              ? "mobilePageActions.coverTooLarge"
              : failure === "cover_not_image"
                ? "mobilePageActions.coverFormats"
                : "mobileSidebar.editFailed",
      );
    } finally {
      editing.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  function capsule(label: string, run: () => void, id?: string, disabled = busy) {
    return (
      <Pressable
        key={id}
        accessibilityRole="button"
        disabled={disabled}
        accessibilityState={{ disabled }}
        onPress={run}
        style={({ pressed }) => [styles.capsule, { backgroundColor: colors.fillSecondary[scheme], opacity: disabled ? 0.5 : pressed ? 0.7 : 1 }]}
      >
        <Text style={[styles.capsuleLabel, { color: colors.tint[scheme] }]}>{label}</Text>
      </Pressable>
    );
  }
  function searchPage(next: Search) {
    setMore(false);
    setMessage(undefined);
    if (next.page === 1) setPhotos([]);
    setSearch(next);
  }
  function chooseSource(item: CoverSource) {
    setSource(item);
    setSearch(undefined);
    setPhotos([]);
    setMore(false);
    setMessage(undefined);
  }
  const header = [styles.header, { color: colors.labelSecondary[scheme] }];
  const secondary = { color: colors.labelSecondary[scheme] };
  return (
    <Sheet
      scheme={scheme}
      title={t("cover.change")}
      cancelLabel={t("common.cancel")}
      onCancel={() => {
        if (!editing.current) close();
      }}
      dirty={busy}
      detents="large"
      grouped
      contentStyle={styles.content}
    >
      <SettingsSection scheme={scheme}>
        {canUpload && (
          <SettingsRow
            scheme={scheme}
            label={t("cover.upload")}
            symbol="photo.on.rectangle"
            disabled={busy}
            onPress={() => void save(pickUpload)}
            chevron={false}
            tinted
          />
        )}
        <SettingsRow
          scheme={scheme}
          label={t("cover.remove")}
          symbol="trash"
          disabled={busy}
          onPress={() => void save(() => setCover(null))}
          chevron={false}
          destructive
        />
      </SettingsSection>
      {gallery && (
        <View style={styles.group}>
          <Text accessibilityRole="header" style={header}>
            {t("cover.gradients").toLocaleUpperCase()}
          </Text>
          <View style={styles.options}>
            {COVER_GRADIENTS.map((name) => capsule(t(`cover.gradient.${name}`), () => void save(() => setCover("gradient:" + name)), name))}
          </View>
        </View>
      )}
      {online && source && (
        <View style={styles.group}>
          <Text accessibilityRole="header" style={header}>
            {t("cover.gallery").toLocaleUpperCase()}
          </Text>
          {sources.length > 1 && (
            <Choices
              hideLabel
              segmented
              label={t("cover.gallery")}
              choices={sources.map((item) => ({ label: COVER_SOURCE_NAMES[item], value: item }))}
              value={source}
              onChange={chooseSource}
              disabled={busy}
            />
          )}
          <SearchField
            placeholder={t("cover.searchPlaceholder", { source: COVER_SOURCE_NAMES[source] })}
            value={query}
            onChangeText={setQuery}
            onSubmit={(text) => {
              if (text.trim()) searchPage({ source, query: text.trim(), page: 1 });
            }}
          />
          <View style={styles.photos}>
            {photos.map((photo) => (
              <Pressable
                key={photo.source + ":" + photo.id}
                accessibilityRole="button"
                disabled={busy}
                accessibilityLabel={photo.alt ? `${photo.alt}, ${photo.credit.author}` : photo.credit.author}
                onPress={() => void save(() => choosePhoto(photo.source, photo.id, photo.thumb))}
                style={({ pressed }) => [styles.photo, pressed && { opacity: 0.7 }]}
              >
                <Image accessible={false} source={{ uri: photo.thumb }} style={[styles.thumbnail, { backgroundColor: colors.fillSecondary[scheme] }]} />
                <Text numberOfLines={1} style={[styles.credit, secondary]}>
                  {photo.credit.author}
                </Text>
              </Pressable>
            ))}
          </View>
          {more && search && capsule(t("cover.more"), () => searchPage({ ...search, page: search.page + 1 }), undefined, busy || search.page >= 50)}
        </View>
      )}
      {!!message && (
        <Text accessibilityRole="alert" style={[styles.credit, secondary]}>
          {t(message, messageValues)}
        </Text>
      )}
    </Sheet>
  );
}

const styles = StyleSheet.create({
  content: { padding: space[5], gap: space[6] },
  group: { gap: space[3] },
  header: { fontSize: typography.sidebarSection.size, lineHeight: typography.sidebarSection.lineHeight, paddingHorizontal: space[4] },
  options: { flexDirection: "row", flexWrap: "wrap", gap: space[2] },
  capsule: { minHeight: hitTarget.min, paddingHorizontal: space[4], justifyContent: "center", alignSelf: "flex-start", borderRadius: radius.capsule },
  capsuleLabel: { fontSize: 15, fontWeight: "600" },
  photos: { flexDirection: "row", flexWrap: "wrap", gap: space[3] },
  photo: { width: 168, gap: space[1] },
  thumbnail: { width: 168, height: 104, borderRadius: radius.card },
  credit: { fontSize: typography.toolbarSubtitle.size, lineHeight: typography.toolbarSubtitle.lineHeight },
});
