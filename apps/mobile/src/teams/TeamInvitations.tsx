import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { AppState, Linking, View } from "react-native";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { SettingsButton, SettingsGroup, SettingsText, styles } from "../account/preferences/SettingsUI";
import { connection, type AccountIdentity } from "../connection";
import { ConnectionError } from "../connection/errors";
import { assertActive } from "../connection/http";
import { onConnectionPathChanged } from "../connection/runtime";
import { dateTimeFormat, intlLocale } from "../reuse/i18n";
import { useAnnounce, useRetryWait } from "../spaces/useSpaceAdmin";
import { openAccountSync } from "../sync/native";
import { invitationExpired, teamClient, teamRouteUnavailable, type TeamInbox, type TeamInvitation } from "./client";
import { liveTeamAccount, refreshTeams } from "./discovery";
import { teamText } from "./messages";

type Inbox = { api: ReturnType<typeof teamClient>; data: TeamInbox };
type Notice = "changed" | "expired" | "joined" | "unknown" | "failed" | "wait" | "waiting";
/** An offer the team can't honour yet, because it is full or its administrator has to approve the person first. */
type Held = { offer: TeamInvitation; message?: string };
const acceptRefusal = (error: unknown): Notice => {
  if (!(error instanceof ConnectionError)) return "unknown";
  if (error.details.status === 412) return "changed";
  if (error.details.status === 404 || error.details.serverCode === "not_found") return "expired";
  if (error.code === "throttled") return "wait";
  if (error.details.status === 409 && error.details.serverCode === "team_member_limit") return "waiting";
  const { status, delivery } = error.details;
  return delivery === "unsent" || (status !== undefined && status >= 400 && status < 500 && status !== 408) ? "failed" : "unknown";
};

/** What the inbox read after the refusal says about the offer. Any difference, such as another role, is a new offer to review. */
const heldNotice = ({ offer }: Held, { invitations }: TeamInbox): Notice => {
  const current = invitations.find(({ id }) => id === offer.id);
  return !current ? "expired" : JSON.stringify(current) === JSON.stringify(offer) ? "waiting" : "changed";
};

/** Mount for one confirmed member authorization. */
export function TeamInvitations({ identity, online, visible }: { identity: AccountIdentity; online: boolean; visible: boolean }) {
  const { locale, t } = useAccountPresentation();
  const text = teamText(locale);
  const [path, setPath] = useState(true);
  const [foreground, setForeground] = useState(() => AppState.currentState == null || AppState.currentState === "active");
  const ready = online && path && foreground && visible;
  const [inbox, setInbox] = useState<Inbox>();
  const [review, setReview] = useState<TeamInvitation>();
  const [notice, setNotice] = useState<Notice>();
  const [held, setHeld] = useState<Held>();
  const [unsupported, setUnsupported] = useState(false);
  const [supported, setSupported] = useState(false);
  const [failed, setFailed] = useState(false);
  const [retryAt, setRetryAt] = useState<number>();
  const wait = useRetryWait(retryAt);
  const cooling = wait > 0;
  const [joining, setJoining] = useState(false);
  const [version, setVersion] = useState(0);
  const reviewSeconds = useRetryWait(review?.expiresAt);
  const expired = !!review && (reviewSeconds === 0 || invitationExpired(review));
  const live = useRef({ ready, inbox, revision: 0 });
  const consent = useRef<TeamInvitation | undefined>(undefined);
  const write = useRef<AbortController | null>(null);
  const refreshCatalog = useRef(false);

  useLayoutEffect(() => {
    const previous = live.current;
    live.current = { ready, inbox: ready ? inbox : undefined, revision: previous.revision + (previous.ready && !ready ? 1 : 0) };
    if (!ready) consent.current = undefined;
  }, [ready, inbox]);
  useLayoutEffect(() => () => write.current?.abort(), []);

  useEffect(() => {
    const pause = () => {
      live.current = { ready: false, inbox: undefined, revision: live.current.revision + 1 };
      consent.current = undefined;
    };
    const network = onConnectionPathChanged((available) => {
      if (available) setVersion((previous) => previous + 1);
      else pause();
      setPath(available);
    });
    const state = AppState.addEventListener("change", (status) => {
      if (status === "active") setVersion((previous) => previous + 1);
      else pause();
      setForeground(status === "active");
    });
    return () => {
      network.remove();
      state.remove();
    };
  }, []);

  useEffect(() => {
    if (!ready || !refreshCatalog.current) return;
    refreshCatalog.current = false;
    void openAccountSync(identity)
      .then((engine) => engine.refreshSpaceCatalog(true))
      .catch(() => undefined);
  }, [identity, ready]);

  useEffect(() => {
    consent.current = undefined;
    setReview(undefined);
    setInbox(undefined);
    if (!ready || joining || cooling) return;
    const controller = new AbortController();
    setFailed(false);
    async function read() {
      try {
        const { request } = await connection.pinAccount(identity);
        const api = teamClient(request);
        const data = await api.inbox(controller.signal);
        if (controller.signal.aborted) return;
        setUnsupported(false);
        setSupported(true);
        setInbox({ api, data });
      } catch (error) {
        if (controller.signal.aborted) return;
        const unavailable = teamRouteUnavailable(error);
        setUnsupported(unavailable);
        setFailed(!unavailable);
        if (error instanceof ConnectionError && error.code === "throttled") setRetryAt(Date.now() + (error.details.retryAfterMs ?? 60_000));
      }
    }
    void read();
    return () => {
      live.current.inbox = undefined;
      controller.abort();
    };
  }, [identity, ready, joining, version, cooling]);

  async function accept(offer: TeamInvitation) {
    if (!inbox || write.current || consent.current !== offer || !live.current.ready || inbox !== live.current.inbox || wait) return;
    const { revision } = live.current;
    const controller = new AbortController();
    write.current = controller;
    consent.current = undefined;
    const { signal } = controller;
    setJoining(true);
    setNotice(undefined);
    setHeld(undefined);
    setReview(undefined);
    let result: Notice;
    try {
      await inbox.api.accept(offer, signal, () => {
        assertActive(signal);
        if (!live.current.ready || live.current.revision !== revision || !liveTeamAccount(identity)) {
          throw new ConnectionError("offline", { delivery: "unsent" });
        }
      });
      result = "joined";
    } catch (error) {
      if (signal.aborted) return;
      result = acceptRefusal(error);
      if (result === "waiting" && error instanceof ConnectionError) setHeld({ offer, message: error.details.memberLimitMessage });
      if (error instanceof ConnectionError && error.code === "throttled") setRetryAt(Date.now() + (error.details.retryAfterMs ?? 60_000));
    }
    if (signal.aborted) return;
    write.current = null;
    live.current.inbox = undefined;
    setNotice(result);
    if (result === "joined" || result === "unknown" || result === "expired") {
      void refreshTeams(identity, true);
      if (liveTeamAccount(identity))
        void openAccountSync(identity)
          .then((engine) => engine.refreshSpaceCatalog(true))
          .catch(() => undefined);
      else refreshCatalog.current = true;
    }
    setVersion((previous) => previous + 1);
    setJoining(false);
  }

  // Nothing is said about a held offer until the inbox confirms it, nor while this account can't be read.
  const answered = ready && !joining ? inbox?.data : undefined;
  const current = notice === "waiting" ? held && answered && heldNotice(held, answered) : notice;
  const announcement =
    current && (current === "waiting" ? [held?.message ?? t("policy.teamMemberLimit"), text("waiting")].join("\n\n") : text(current));
  useAnnounce(visible ? announcement : undefined);
  if (!visible || unsupported || (!ready && !supported && !announcement)) return null;
  const data = ready ? inbox?.data : undefined;
  const detail = (offer: TeamInvitation) => {
    const role = t(offer.role === "admin" ? "admin.admin" : "admin.member");
    const expiry = dateTimeFormat({ dateStyle: "medium", timeStyle: "short" }, intlLocale(locale)).format(offer.expiresAt);
    return text("offer", { role, date: expiry });
  };
  return (
    <SettingsGroup title={text("invitations")}>
      {!ready && <SettingsText kind="detail">{t("mobileAuth.offline")}</SettingsText>}
      {ready && !data && !failed && !joining && !wait && <SettingsText kind="detail">{t("common.loading")}</SettingsText>}
      {announcement && <SettingsText kind="detail">{announcement}</SettingsText>}
      {failed && <SettingsText kind="detail">{text("readFailed")}</SettingsText>}
      {wait > 0 && <SettingsText kind="detail">{t("mobileSpaces.retrySeconds", { count: wait })}</SettingsText>}
      {data && !data.mailboxVerified && (
        <View style={styles.actions}>
          <SettingsText kind="detail">{text("verify")}</SettingsText>
          <SettingsButton
            label={text("openProfile")}
            onPress={() => void Linking.openURL(identity.issuer + "/account/profile?confirmMailbox=1").catch(() => setNotice("failed"))}
          />
        </View>
      )}
      {data?.mailboxVerified && !data.invitations.length && <SettingsText kind="detail">{text("empty")}</SettingsText>}
      {data?.invitations.map((offer) => (
        <View key={offer.id} style={styles.actions}>
          <SettingsText>{offer.teamName}</SettingsText>
          <SettingsText kind="detail">{detail(offer)}</SettingsText>
          <SettingsButton
            label={text("review")}
            accessibilityLabel={`${text("review")} · ${offer.teamName}`}
            disabled={joining || wait > 0 || invitationExpired(offer)}
            onPress={() => {
              if (!live.current.ready || live.current.inbox !== inbox || write.current || invitationExpired(offer)) return;
              consent.current = offer;
              setReview(offer);
            }}
          />
        </View>
      ))}
      {ready && review && (
        <View style={styles.actions}>
          <SettingsText kind="header">{review.teamName}</SettingsText>
          <SettingsText kind="detail">{detail(review)}</SettingsText>
          <SettingsText>{text(expired ? "expired" : "consent")}</SettingsText>
          <SettingsButton
            label={t("common.cancel")}
            onPress={() => {
              consent.current = undefined;
              setReview(undefined);
            }}
          />
          <SettingsButton label={text("join")} disabled={expired || joining || wait > 0} onPress={() => void accept(review)} />
        </View>
      )}
      {joining && <SettingsText kind="detail">{t("common.loading")}</SettingsText>}
      <SettingsButton
        label={text("refreshInbox")}
        disabled={!ready || joining || wait > 0}
        onPress={() => {
          live.current.inbox = undefined;
          consent.current = undefined;
          setReview(undefined);
          setNotice(undefined);
          setHeld(undefined);
          setVersion((previous) => previous + 1);
        }}
      />
    </SettingsGroup>
  );
}
