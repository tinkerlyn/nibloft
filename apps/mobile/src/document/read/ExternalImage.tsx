import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, Text } from "react-native";
import type { ImageProfile } from "../../../modules/connection-keychain";
import { ConnectionError } from "../../connection/errors";
import { colors, hitTarget, space, typography } from "../../design/tokens";
import type { Locale } from "../../reuse/i18n";
import type { CardPreview } from "./model";
import { typeStyle, type Reader } from "./Prose";

const labels = {
  en: { load: "Load image", retry: "Retry image" },
  de: { load: "Bild laden", retry: "Bild erneut laden" },
  es: { load: "Cargar imagen", retry: "Reintentar carga" },
  fr: { load: "Charger l’image", retry: "Réessayer" },
  it: { load: "Carica immagine", retry: "Riprova" },
} satisfies Record<Locale, { load: string; retry: string }>;

const unsupported = {
  en: "Use a static JPEG, PNG or WebP. Maximum 16 MP, 8192 px per side and",
  de: "Statisches JPEG-, PNG- oder WebP-Bild verwenden. Maximal 16 MP, 8192 px pro Seite und",
  es: "Usa un JPEG, PNG o WebP estático. Máximo 16 MP, 8192 px por lado y",
  fr: "Utilisez une image fixe JPEG, PNG ou WebP. Maximum 16 Mpx, 8192 px par côté et",
  it: "Usa un’immagine statica JPEG, PNG o WebP. Massimo 16 MP, 8192 px per lato e",
} satisfies Record<Locale, string>;

type Loaded = { uri: string; width: number; height: number };

type Props = {
  presentation: Pick<Reader, "scheme" | "t" | "locale">;
  description?: string;
  preview: CardPreview;
  profile: ImageProfile;
  access: NonNullable<Reader["previews"]>;
  children: (uri?: string, failed?: () => void, original?: Loaded) => ReactNode;
};

/** Never carry consent, a pending request or a decoded image to a different source. */
export function ExternalImage(props: Props) {
  return <ImageAction key={JSON.stringify([props.access.scope, props.preview.url, props.profile])} {...props} />;
}

function ImageAction({ presentation, description, preview, profile, access, children }: Props) {
  const { scheme, t, locale = "en" } = presentation;
  const controller = useRef<AbortController | null | "closed">(null);
  const [state, setState] = useState<"idle" | "loading" | "failed" | "unsupported" | Loaded>("idle");
  useLayoutEffect(() => {
    if (controller.current === "closed") controller.current = null;
    return () => {
      if (controller.current !== "closed") controller.current?.abort();
      controller.current = "closed";
    };
  }, []);

  async function press() {
    if (controller.current === "closed") return;
    if (controller.current) {
      controller.current.abort();
      controller.current = null;
      setState("idle");
      return;
    }
    const request = new AbortController();
    controller.current = request;
    setState("loading");
    const result = await access
      .load(preview, request.signal, profile)
      .catch((error: unknown) =>
        error instanceof ConnectionError && (error.code === "response_too_large" || error.code === "malformed") ? ("unsupported" as const) : undefined,
      );
    if (request.signal.aborted) return;
    controller.current = null;
    if (result === "unsupported") setState(result);
    else setState(result && /^data:image\/(jpeg|png);base64,/.test(result.uri) ? result : "failed");
  }

  if (typeof state === "object") return children(state.uri, () => setState("failed"), state);
  const label = state === "loading" ? t("common.cancel") : state === "idle" ? labels[locale].load : labels[locale].retry;
  const hint = state === "unsupported" ? `${unsupported[locale]} ${profile === "link" ? 2 : 8} MiB.` : undefined;
  return (
    <>
      {/* TODO(components.md: Tappable) Use the shared pointer effect when available. */}
      <Pressable
        accessibilityRole="button"
        accessibilityHint={hint}
        accessibilityLabel={[label, preview.host, description].filter(Boolean).join(", ")}
        onPress={press}
        style={({ pressed }) => [styles.action, { backgroundColor: (pressed ? colors.fillPressed : colors.fillSecondary)[scheme] }]}
      >
        <Text dynamicTypeRamp="footnote" style={[typeStyle(typography.cardMeta), { color: colors.tint[scheme] }]}>
          {label}
        </Text>
        <Text dynamicTypeRamp="footnote" style={[typeStyle(typography.cardMeta), { color: colors.labelSecondary[scheme] }]}>
          {preview.host}
        </Text>
        {hint && (
          <Text dynamicTypeRamp="footnote" style={[typeStyle(typography.cardMeta), { color: colors.labelSecondary[scheme] }]}>
            {hint}
          </Text>
        )}
      </Pressable>
      {children()}
    </>
  );
}

const styles = StyleSheet.create({
  action: { maxWidth: "100%", minHeight: hitTarget.min, paddingHorizontal: space[3], paddingVertical: space[2], justifyContent: "center" },
});
