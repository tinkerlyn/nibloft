import { useEffect, useRef, useState } from "react";
import { Image, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { COVER_GRADIENTS, COVER_SOURCE_NAMES, type CoverSource } from "../reuse/covers";

import { colors, hitTarget, radius, space, typography, type Scheme } from "../design/tokens";
import type { Translate } from "../sidebar/model";
import type { LifecycleResult } from "./edits";
import { coverFailure, type coverGallery } from "./covers";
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
    try {
      const result = await change();
      if (!mounted.current) return;
      if (result === "queued" || result === "unchanged") close();
      else if (result) setMessage(lifecycleMessages[result]);
    } catch (error) {
      if (!mounted.current) return;
      const failure = coverFailure(error);
      setMessage(
        failure === "cover_storage_limit"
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

  function button(label: string, run: () => void, id?: string, disabled = busy) {
    return (
      <Pressable key={id} accessibilityRole="button" disabled={disabled} accessibilityState={{ disabled }} onPress={run} style={styles.button}>
        <Text style={{ color: colors.tint[scheme], fontSize: typography.button.size }}>{label}</Text>
      </Pressable>
    );
  }
  function searchPage(next: Search) {
    setMore(false);
    setMessage(undefined);
    if (next.page === 1) setPhotos([]);
    setSearch(next);
  }
  const foreground = { color: colors.labelPrimary[scheme] };
  return (
    <Modal
      visible
      presentationStyle="formSheet"
      animationType="none"
      onRequestClose={() => {
        if (!editing.current) close();
      }}
    >
      <SafeAreaView style={[styles.sheet, { backgroundColor: colors.background[scheme] }]}>
        <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}>
          <Text accessibilityRole="header" dynamicTypeRamp="title2" style={[styles.title, foreground]}>
            {t("cover.change")}
          </Text>
          {canUpload && button(t("cover.upload"), () => void save(pickUpload))}
          {button(t("cover.remove"), () => void save(() => setCover(null)))}
          {gallery && (
            <>
              <Text accessibilityRole="header" dynamicTypeRamp="headline" style={foreground}>
                {t("cover.gradients")}
              </Text>
              <View style={styles.options}>
                {COVER_GRADIENTS.map((name) => button(t(`cover.gradient.${name}`), () => void save(() => setCover("gradient:" + name)), name))}
              </View>
            </>
          )}
          {online && source && (
            <>
              <Text accessibilityRole="header" dynamicTypeRamp="headline" style={foreground}>
                {t("cover.gallery")}
              </Text>
              <View style={styles.options}>
                {sources.map((item) => (
                  <Pressable
                    key={item}
                    accessibilityRole="button"
                    accessibilityState={{ selected: item === source, disabled: busy }}
                    disabled={busy}
                    onPress={() => {
                      setSource(item);
                      setSearch(undefined);
                      setPhotos([]);
                      setMore(false);
                      setMessage(undefined);
                    }}
                    style={[styles.button, item === source && { backgroundColor: colors.fillSelected[scheme] }]}
                  >
                    <Text style={foreground}>{COVER_SOURCE_NAMES[item]}</Text>
                  </Pressable>
                ))}
              </View>
              <TextInput
                accessibilityLabel={t("cover.searchPlaceholder", { source: COVER_SOURCE_NAMES[source] })}
                placeholder={t("cover.searchPlaceholder", { source: COVER_SOURCE_NAMES[source] })}
                placeholderTextColor={colors.labelSecondary[scheme]}
                style={[styles.input, foreground, { borderColor: colors.separator[scheme] }]}
                value={query}
                onChangeText={setQuery}
                maxLength={200}
                returnKeyType="search"
                onSubmitEditing={() => {
                  if (query.trim()) searchPage({ source, query: query.trim(), page: 1 });
                }}
              />
              {button(t("search.title"), () => searchPage({ source, query: query.trim(), page: 1 }), undefined, busy || !query.trim())}
            </>
          )}
          {photos.map((photo) => (
            <Pressable
              key={photo.source + ":" + photo.id}
              accessibilityRole="button"
              disabled={busy}
              accessibilityLabel={photo.alt ? `${photo.alt}, ${photo.credit.author}` : photo.credit.author}
              onPress={() => void save(() => choosePhoto(photo.source, photo.id, photo.thumb))}
              style={styles.photo}
            >
              <Image accessible={false} source={{ uri: photo.thumb }} style={styles.thumbnail} />
              <Text style={foreground}>{photo.alt || photo.credit.author}</Text>
              {!!photo.alt && <Text style={{ color: colors.labelSecondary[scheme] }}>{photo.credit.author}</Text>}
            </Pressable>
          ))}
          {online && more && search && button(t("cover.more"), () => searchPage({ ...search, page: search.page + 1 }), undefined, busy || search.page >= 50)}
          {!!message && (
            <Text accessibilityRole="alert" style={foreground}>
              {t(message)}
            </Text>
          )}
          {button(t("common.cancel"), close)}
        </ScrollView>
      </SafeAreaView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  sheet: { flex: 1 },
  content: { padding: space[5], gap: space[3] },
  title: { fontSize: typography.heading2.size, fontWeight: typography.heading2.weight },
  options: { flexDirection: "row", flexWrap: "wrap", gap: space[2] },
  button: { minHeight: hitTarget.min, padding: space[2], justifyContent: "center", borderRadius: radius.control },
  input: { minHeight: hitTarget.min, padding: space[2], borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.control, fontSize: typography.button.size },
  photo: { alignItems: "flex-start", gap: space[2], paddingVertical: space[2] },
  thumbnail: { width: 144, height: 88, borderRadius: radius.control },
});
