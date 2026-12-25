import { Check, Copy, Eye, EyeOff, KeyRound, RotateCw, Trash2 } from "lucide-react";
import { dateTimeFormat, t, type MessageKey } from "@nibloft/shared";
import { Button, Field, Modal, Select } from "../components/ui";
import {
  EXPIRY_CHOICES,
  OVERLAP_CHOICES,
  SCOPE_KINDS,
  WRITE_ACTIONS,
  type AccountChoice,
  type MachineAction,
  type MachineAuditEntry,
  type MachineKey,
  type MachineScopeKind,
} from "./client";
import {
  canSelectIssueAction,
  effectiveStatus,
  issueActions,
  type ActivityState,
  type IssueForm,
  type IssuedSecret,
  type MachineKeysController,
  type MachineKeysState,
  type RotateForm,
} from "./controller";

/*
 * The screen, as a function of the controller's state. It keeps no state and uses no hooks of its own: every change
 * goes through the controller, which is what the tests drive.
 */

const DOCS_URL = "https://github.com/tinkerlyn/nibloft/blob/main/docs/API.md#machine-api";
const SOON_MS = 7 * 86_400_000;

const stamp = (iso: string) => dateTimeFormat({ dateStyle: "medium", timeStyle: "short" }).format(new Date(iso));
const day = (iso: string | Date) => dateTimeFormat({ dateStyle: "medium" }).format(typeof iso === "string" ? new Date(iso) : iso);

const ACTION_KEYS: Record<MachineAction, MessageKey> = {
  "accounts:read": "machineKeys.action.accountsRead",
  "accounts:write": "machineKeys.action.accountsWrite",
  "accounts:identity-check": "machineKeys.action.accountsIdentityCheck",
  "accounts:identity-confirm": "machineKeys.action.accountsIdentityConfirm",
  "teams:write": "machineKeys.action.teamsWrite",
  "team-keys:write": "machineKeys.action.teamKeysWrite",
  "members:read": "machineKeys.action.membersRead",
  "members:match": "machineKeys.action.membersMatch",
  "members:write": "machineKeys.action.membersWrite",
  "groups:read": "machineKeys.action.groupsRead",
  "groups:write": "machineKeys.action.groupsWrite",
  "policy:read": "machineKeys.action.policyRead",
  "policy:write": "machineKeys.action.policyWrite",
  "usage:read": "machineKeys.action.usageRead",
  "ai:verify-actor": "machineKeys.action.aiVerifyActor",
  "backup:read": "machineKeys.action.backupRead",
  "backup:run": "machineKeys.action.backupRun",
  "scoped-backups:run": "machineKeys.action.scopedBackupsRun",
  "audit:read": "machineKeys.action.auditRead",
};

const SCOPE_KEYS: Record<MachineScopeKind, { label: MessageKey; help: MessageKey }> = {
  instance: { label: "machineKeys.form.scopeInstance", help: "machineKeys.form.scopeInstanceHelp" },
  team: { label: "machineKeys.form.scopeTeam", help: "machineKeys.form.scopeTeamHelp" },
  account: { label: "machineKeys.form.scopeAccount", help: "machineKeys.form.scopeAccountHelp" },
};

const STATUS_STYLE = {
  active: "bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-300",
  expired: "bg-amber-100 text-amber-900 dark:bg-amber-900/40 dark:text-amber-200",
  revoked: "bg-neutral-200 text-neutral-700 dark:bg-neutral-800 dark:text-neutral-300",
} as const;

/** A day count as "In 30 days"; null as "Never". */
const lifetime = (days: number | null) => (days === null ? t("tokens.never") : t("tokens.days", { count: days }));

/** An overlap in minutes as "None", "15 minutes", "1 hour". */
const overlap = (minutes: number) =>
  minutes === 0
    ? t("machineKeys.overlap.none")
    : minutes % 60 === 0
      ? t("machineKeys.overlap.hours", { count: minutes / 60 })
      : t("machineKeys.overlap.minutes", { count: minutes });

function accountLabel(account: AccountChoice): string {
  const name = `${account.name} (${account.email})`;
  return account.pendingActivation ? t("machineKeys.accountPendingActivation", { name }) : name;
}

/** Who a key is for, in words: the instance, a team, or an account by name when it is known. */
export function scopeLabel(scope: MachineKey["scope"], accounts: AccountChoice[]): string {
  if (scope.kind === "instance") return t("machineKeys.scope.instance");
  if (scope.kind === "team") return t("machineKeys.scope.team", { id: scope.id ?? "?" });
  const person = accounts.find((a) => a.id === scope.id);
  return t("machineKeys.scope.account", { name: person ? accountLabel(person) : (scope.id ?? "?") });
}

const fieldId = (action: string) => `mk-action-${action.replace(":", "-")}`;

export function MachineKeysView({ state, controller, now }: { state: MachineKeysState; controller: MachineKeysController; now: Date }) {
  const { keys, form, revoke, issued, notice, busy } = state;
  const revoking = revoke ? keys.items.find((k) => k.id === revoke.keyId) : undefined;
  return (
    <section aria-labelledby="mk-title" data-machine-keys>
      <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
        <h2 id="mk-title" className="text-lg font-semibold">
          {t("machineKeys.title")}
        </h2>
        {!form && (
          <Button type="button" onClick={controller.openForm} disabled={busy !== null} data-issue-key>
            <KeyRound size={14} /> {t("machineKeys.issue")}
          </Button>
        )}
      </div>
      <p className="mb-3 text-sm text-neutral-500">
        {t("machineKeys.intro")}{" "}
        <a href={DOCS_URL} target="_blank" rel="noopener noreferrer" className="text-blue-600 underline dark:text-blue-400">
          {t("machineKeys.docs")}
        </a>
      </p>
      {/* Polite announcements of what just happened; never anything secret. */}
      <div role="status" aria-live="polite" data-machine-notice>
        {notice && <p className="mb-3 rounded-md bg-green-50 px-3 py-2 text-sm text-green-900 dark:bg-green-950/40 dark:text-green-200">{notice}</p>}
      </div>
      {form && <IssueFormView form={form} accounts={state.accounts} busy={busy === "issue"} controller={controller} now={now} />}
      <KeyList state={state} controller={controller} now={now} />
      {issued && <SecretDialog issued={issued} controller={controller} />}
      {revoke && revoking && (
        <Modal title={t("machineKeys.revoke.title", { name: revoking.name })} onClose={controller.cancelRevoke} trapFocus locked={busy === "revoke"}>
          <div className="space-y-4 text-sm">
            <p>{t("machineKeys.revoke.body", { prefix: revoking.prefix })}</p>
            {revoking.actions.some((action) => action === "backup:run" || action === "scoped-backups:run") && <p>{t("machineKeys.revoke.backupRun")}</p>}
            {revoking.actions.includes("team-keys:write") && <p>{t("machineKeys.revoke.teamKeys")}</p>}
            {revoke.error && (
              <p role="alert" className="text-red-600">
                {revoke.error}
              </p>
            )}
            <div className="flex flex-wrap justify-end gap-2">
              <Button type="button" variant="ghost" onClick={controller.cancelRevoke} disabled={busy === "revoke"}>
                {t("common.cancel")}
              </Button>
              <Button type="button" variant="danger" onClick={() => void controller.confirmRevoke()} disabled={busy === "revoke"} data-confirm-revoke>
                <Trash2 size={14} /> {t("machineKeys.revoke.confirm")}
              </Button>
            </div>
          </div>
        </Modal>
      )}
    </section>
  );
}

function KeyList({ state, controller, now }: { state: MachineKeysState; controller: MachineKeysController; now: Date }) {
  const { keys } = state;
  return (
    <div aria-busy={keys.status === "loading"}>
      {keys.status === "error" && (
        <div
          role="alert"
          className="mb-3 flex flex-wrap items-center gap-2 rounded-md bg-red-50 px-3 py-2 text-sm text-red-800 dark:bg-red-950/40 dark:text-red-200"
        >
          <span className="min-w-0 flex-1">
            {t("machineKeys.loadError")} {keys.error}
          </span>
          <Button type="button" variant="ghost" onClick={() => void controller.load()}>
            {t("machineKeys.reload")}
          </Button>
        </div>
      )}
      {keys.status === "loading" && !keys.items.length && <p className="text-sm text-neutral-500">{t("common.loading")}</p>}
      {keys.status === "ready" && !keys.items.length && <p className="text-sm text-neutral-500">{t("machineKeys.empty")}</p>}
      {keys.items.length > 0 && (
        <ul aria-label={t("machineKeys.title")} className="space-y-3">
          {keys.items.map((key) => (
            <KeyCard key={key.id} item={key} state={state} controller={controller} now={now} />
          ))}
        </ul>
      )}
    </div>
  );
}

function KeyCard({ item, state, controller, now }: { item: MachineKey; state: MachineKeysState; controller: MachineKeysController; now: Date }) {
  const status = effectiveStatus(item, now);
  const live = status === "active";
  const soon = live && item.expiresAt !== null && new Date(item.expiresAt).getTime() - now.getTime() < SOON_MS;
  const rotating = state.rotate?.keyId === item.id ? state.rotate : null;
  const activity = state.activity?.keyId === item.id ? state.activity : null;
  const idle = state.busy === null;
  return (
    <li className="rounded-lg border border-neutral-200 p-3 text-sm dark:border-neutral-800" data-machine-key={item.id} data-status={status}>
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="min-w-0 font-medium break-words">{item.name}</h3>
        <span className={`rounded px-1.5 py-0.5 text-xs ${STATUS_STYLE[status]}`} data-key-status>
          {t(`machineKeys.status.${status}`)}
        </span>
        <code className="text-xs text-neutral-500">{item.prefix}…</code>
        {item.rotatedFrom && <span className="text-xs text-neutral-500">{t("machineKeys.rotatedFrom")}</span>}
        {item.issuedBy && (
          <span className="min-w-0 text-xs break-words text-neutral-500" data-issued-by={item.issuedBy}>
            {t("machineKeys.issuedBy", { name: state.keys.items.find((k) => k.id === item.issuedBy)?.name ?? item.issuedBy })}
          </span>
        )}
      </div>
      <p className="mt-1 text-neutral-700 dark:text-neutral-300">{scopeLabel(item.scope, state.accounts)}</p>
      <ul aria-label={t("machineKeys.form.actions")} className="mt-1.5 flex flex-wrap gap-1.5">
        {item.actions.map((action) => (
          <li
            key={action}
            className={`rounded px-1.5 py-0.5 font-mono text-xs ${WRITE_ACTIONS.includes(action as MachineAction) ? "bg-amber-50 text-amber-900 dark:bg-amber-950/40 dark:text-amber-200" : "bg-neutral-100 dark:bg-neutral-800"}`}
          >
            {action}
          </li>
        ))}
      </ul>
      <p className="mt-1.5 text-xs text-neutral-500">
        {t("machineKeys.createdOn", { date: day(item.createdAt) })} ·{" "}
        {item.lastUsedAt ? t("tokens.lastUsed", { date: stamp(item.lastUsedAt) }) : t("tokens.neverUsed")}
      </p>
      <p className={`text-xs ${status === "expired" || soon ? "text-amber-700 dark:text-amber-400" : "text-neutral-500"}`} data-key-expiry>
        {item.revokedAt
          ? t("machineKeys.revokedOn", { date: stamp(item.revokedAt) })
          : status === "revoked"
            ? t("machineKeys.endedWithIssuer")
            : item.expiresAt
              ? status === "expired"
                ? `${t("tokens.expired")} ${day(item.expiresAt)}`
                : t("tokens.expiresOn", { date: stamp(item.expiresAt) })
              : t("machineKeys.noExpiry")}
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        <Button
          type="button"
          variant="ghost"
          className="border border-neutral-200 dark:border-neutral-700"
          aria-expanded={activity !== null}
          aria-label={t("machineKeys.activityOf", { name: item.name })}
          onClick={() => void controller.showActivity(item.id)}
        >
          {t("machineKeys.activity")}
        </Button>
        {live && (
          <Button
            type="button"
            variant="ghost"
            className="border border-neutral-200 dark:border-neutral-700"
            aria-expanded={rotating !== null}
            aria-label={t("machineKeys.rotateKey", { name: item.name })}
            disabled={!idle}
            onClick={() => controller.openRotate(item.id)}
          >
            <RotateCw size={14} /> {t("machineKeys.rotate")}
          </Button>
        )}
        {live && (
          <Button
            type="button"
            variant="danger"
            className="border border-red-200 dark:border-red-900"
            aria-label={t("machineKeys.revokeKey", { name: item.name })}
            disabled={!idle}
            onClick={() => controller.askRevoke(item.id)}
          >
            <Trash2 size={14} /> {t("machineKeys.revoke.action")}
          </Button>
        )}
      </div>
      {rotating && <RotatePanel form={rotating} item={item} busy={state.busy === "rotate"} controller={controller} now={now} />}
      {activity && <ActivityPanel activity={activity} name={item.name} controller={controller} />}
    </li>
  );
}

function ExpiryChoice({ value, onChange, label, now }: { value: number | null; onChange: (days: number | null) => void; label: string; now: Date }) {
  return (
    <div>
      <label className="block text-sm">
        <span className="mb-1 block font-medium">{label}</span>
        <Select
          value={value === null ? "never" : String(value)}
          onChange={(e) => onChange(e.target.value === "never" ? null : Number(e.target.value))}
          aria-describedby="mk-expiry-hint"
        >
          {EXPIRY_CHOICES.map((days) => (
            <option key={days} value={days}>
              {lifetime(days)}
            </option>
          ))}
          <option value="never">{lifetime(null)}</option>
        </Select>
      </label>
      <p id="mk-expiry-hint" className={`mt-1 text-xs ${value === null ? "text-amber-700 dark:text-amber-400" : "text-neutral-500"}`}>
        {value === null ? t("machineKeys.expiry.never") : t("machineKeys.expiry.on", { date: day(new Date(now.getTime() + value * 86_400_000)) })}
      </p>
    </div>
  );
}

function IssueFormView({
  form,
  accounts,
  busy,
  controller,
  now,
}: {
  form: IssueForm;
  accounts: AccountChoice[];
  busy: boolean;
  controller: MachineKeysController;
  now: Date;
}) {
  const pendingActivation = accounts.find((account) => account.id === form.accountId)?.pendingActivation === true;
  const allowed = issueActions(form.scope, pendingActivation);
  return (
    <form
      noValidate
      aria-labelledby="mk-form-title"
      className="mb-4 space-y-4 rounded-lg border border-neutral-200 p-3 sm:p-4 dark:border-neutral-800"
      data-machine-key-form
      onSubmit={(e) => {
        e.preventDefault();
        void controller.submitIssue();
      }}
    >
      <h3 id="mk-form-title" className="font-medium">
        {t("machineKeys.form.title")}
      </h3>
      <div className="max-w-md">
        <Field
          label={t("machineKeys.form.name")}
          value={form.name}
          onChange={(e) => controller.setName(e.target.value)}
          maxLength={100}
          required
          autoComplete="off"
          autoFocus
          aria-describedby="mk-name-help"
        />
        <p id="mk-name-help" className="mt-1 text-xs text-neutral-500">
          {t("machineKeys.form.nameHelp")}
        </p>
      </div>
      <fieldset className="space-y-2">
        <legend className="mb-1 text-sm font-medium">{t("machineKeys.form.scope")}</legend>
        {SCOPE_KINDS.map((kind) => (
          <label key={kind} className="flex items-start gap-2 text-sm">
            <input
              type="radio"
              name="mk-scope"
              value={kind}
              className="mt-0.5 h-4 w-4 accent-blue-600"
              checked={form.scope === kind}
              onChange={() => controller.setScope(kind)}
            />
            <span>
              <span className="block font-medium">{t(SCOPE_KEYS[kind].label)}</span>
              <span className="block text-xs text-neutral-500">{t(SCOPE_KEYS[kind].help)}</span>
            </span>
          </label>
        ))}
        {form.scope === "team" && (
          <div className="max-w-md pl-6">
            <Field
              label={t("machineKeys.form.teamId")}
              value={form.teamId}
              onChange={(e) => controller.setTeamId(e.target.value)}
              maxLength={64}
              required
              autoComplete="off"
              spellCheck={false}
              aria-describedby="mk-team-help"
            />
            <p id="mk-team-help" className="mt-1 text-xs text-neutral-500">
              {t("machineKeys.form.teamIdHelp")}
            </p>
          </div>
        )}
        {form.scope === "account" && (
          <div className="max-w-md pl-6">
            <label className="block text-sm">
              <span className="mb-1 block font-medium">{t("machineKeys.form.account")}</span>
              <Select className="w-full" value={form.accountId} onChange={(e) => controller.setAccountId(e.target.value)} required>
                <option value="">{t("machineKeys.form.chooseAccount")}</option>
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {accountLabel(a)}
                  </option>
                ))}
              </Select>
            </label>
          </div>
        )}
      </fieldset>
      <fieldset>
        <legend className="mb-1 text-sm font-medium">{t("machineKeys.form.actions")}</legend>
        <p className="mb-2 text-xs text-neutral-500">
          {t(pendingActivation ? "machineKeys.form.pendingActionsHelp" : "machineKeys.form.actionsHelp")}
        </p>
        {form.dropped && (
          <p role="status" className="mb-2 text-xs text-amber-700 dark:text-amber-400">
            {t("machineKeys.form.dropped")}
          </p>
        )}
        <div className="grid gap-2 sm:grid-cols-2">
          {allowed.map((action) => (
            <label key={action} className="flex items-start gap-2 rounded-md border border-neutral-200 p-2 text-sm dark:border-neutral-800">
              <input
                type="checkbox"
                className="mt-0.5 h-4 w-4 shrink-0 accent-blue-600"
                checked={form.actions.includes(action)}
                disabled={!canSelectIssueAction(action, form.actions, pendingActivation)}
                aria-describedby={fieldId(action)}
                onChange={(e) => controller.toggleAction(action, e.target.checked)}
              />
              <span className="min-w-0">
                <code className="text-xs font-semibold break-all">{action}</code>
                {WRITE_ACTIONS.includes(action) && (
                  <span className="ml-1.5 rounded bg-amber-100 px-1 py-0.5 text-xs text-amber-900 dark:bg-amber-900/40 dark:text-amber-200">
                    {t("machineKeys.form.changesData")}
                  </span>
                )}
                <span id={fieldId(action)} className="mt-0.5 block text-xs text-neutral-500">
                  {t(ACTION_KEYS[action])}
                </span>
              </span>
            </label>
          ))}
        </div>
        {form.actions.includes("policy:write") && (
          <p role="status" className="mt-2 text-sm text-amber-700 dark:text-amber-400">
            {t("machineKeys.form.policyWriteWarning")}
          </p>
        )}
        {form.actions.includes("accounts:identity-confirm") && (
          <p role="status" className="mt-2 text-sm text-amber-700 dark:text-amber-400">
            {t("machineKeys.form.identityConfirmWarning")}
          </p>
        )}
        {form.actions.includes("team-keys:write") && (
          <p role="status" className="mt-2 text-sm text-amber-700 dark:text-amber-400">
            {t("machineKeys.form.teamKeysWarning")}
          </p>
        )}
      </fieldset>
      <div className="max-w-xs">
        <ExpiryChoice value={form.expiresInDays} onChange={controller.setExpiry} label={t("tokens.expires")} now={now} />
      </div>
      {form.error && (
        <p role="alert" id="mk-form-error" className="text-sm text-red-600">
          {form.error}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={busy} aria-describedby={form.error ? "mk-form-error" : undefined}>
          {busy ? t("machineKeys.form.issuing") : t("machineKeys.form.submit")}
        </Button>
        <Button type="button" variant="ghost" onClick={controller.closeForm} disabled={busy}>
          {t("common.cancel")}
        </Button>
      </div>
    </form>
  );
}

function RotatePanel({
  form,
  item,
  busy,
  controller,
  now,
}: {
  form: RotateForm;
  item: MachineKey;
  busy: boolean;
  controller: MachineKeysController;
  now: Date;
}) {
  return (
    <form
      noValidate
      aria-label={t("machineKeys.rotate.title", { name: item.name })}
      className="mt-3 space-y-3 rounded-md bg-neutral-50 p-3 dark:bg-neutral-950"
      data-rotate-form
      onSubmit={(e) => {
        e.preventDefault();
        void controller.submitRotate();
      }}
    >
      <p className="text-sm font-medium">{t("machineKeys.rotate.title", { name: item.name })}</p>
      <p className="text-xs text-neutral-500">{t("machineKeys.rotate.help")}</p>
      {item.actions.includes("team-keys:write") && <p className="text-xs text-neutral-500">{t("machineKeys.rotate.teamKeys")}</p>}
      <label className="block max-w-xs text-sm">
        <span className="mb-1 block font-medium">{t("machineKeys.rotate.overlap")}</span>
        <Select
          className="w-full"
          value={String(form.overlapMinutes)}
          onChange={(e) => controller.setOverlap(Number(e.target.value))}
          aria-describedby="mk-overlap-hint"
        >
          {OVERLAP_CHOICES.map((minutes) => (
            <option key={minutes} value={minutes}>
              {overlap(minutes)}
            </option>
          ))}
        </Select>
        <span id="mk-overlap-hint" className="mt-1 block text-xs text-neutral-500">
          {t("machineKeys.rotate.overlapHelp")}
        </span>
      </label>
      <div className="max-w-xs">
        <ExpiryChoice value={form.expiresInDays} onChange={controller.setRotateExpiry} label={t("machineKeys.rotate.newExpiry")} now={now} />
      </div>
      {form.error && (
        <p role="alert" className="text-sm text-red-600">
          {form.error}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={busy}>
          {busy ? t("machineKeys.rotate.rotating") : t("machineKeys.rotate.submit")}
        </Button>
        <Button type="button" variant="ghost" onClick={controller.closeRotate} disabled={busy}>
          {t("common.cancel")}
        </Button>
      </div>
    </form>
  );
}

function ActivityRow({ entry }: { entry: MachineAuditEntry }) {
  const failed = entry.status >= 400;
  return (
    <li
      className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 border-t border-neutral-200 py-1.5 first:border-t-0 dark:border-neutral-800"
      data-activity-entry={entry.id}
    >
      <time dateTime={entry.createdAt} className="text-neutral-500">
        {stamp(entry.createdAt)}
      </time>
      <code className="min-w-0 break-all">{entry.event}</code>
      <span className="min-w-0 break-all text-neutral-500">
        {entry.method} {entry.route}
      </span>
      <span className={failed ? "font-medium text-red-600 dark:text-red-400" : "text-neutral-500"}>{entry.status}</span>
      {entry.ip && <span className="text-neutral-500">{t("machineKeys.activity.from", { ip: entry.ip })}</span>}
    </li>
  );
}

function ActivityPanel({ activity, name, controller }: { activity: ActivityState; name: string; controller: MachineKeysController }) {
  return (
    <div
      className="mt-3 rounded-md bg-neutral-50 p-3 text-xs dark:bg-neutral-950"
      role="region"
      aria-label={t("machineKeys.activityOf", { name })}
      aria-busy={activity.status === "loading"}
      data-activity
    >
      <div className="mb-1 flex items-center justify-between gap-2">
        <p className="text-sm font-medium">{t("machineKeys.activityOf", { name })}</p>
        <Button type="button" variant="ghost" onClick={controller.hideActivity}>
          {t("common.close")}
        </Button>
      </div>
      {activity.status === "loading" && <p className="text-neutral-500">{t("common.loading")}</p>}
      {activity.error && (
        <p role="alert" className="text-red-600">
          {activity.error}
        </p>
      )}
      {activity.status === "ready" && !activity.entries.length && <p className="text-neutral-500">{t("machineKeys.activity.empty")}</p>}
      {activity.entries.length > 0 && (
        <ol>
          {activity.entries.map((entry) => (
            <ActivityRow key={entry.id} entry={entry} />
          ))}
        </ol>
      )}
      {activity.next && (
        <Button type="button" variant="ghost" className="mt-1" disabled={activity.loadingMore} onClick={() => void controller.moreActivity()}>
          {t("machineKeys.activity.more")}
        </Button>
      )}
    </div>
  );
}

/** The key just made, shown this once: hidden until asked for, copied only on purpose, gone when dismissed. */
function SecretDialog({ issued, controller }: { issued: IssuedSecret; controller: MachineKeysController }) {
  const title = issued.kind === "rotated" ? t("machineKeys.secret.rotatedTitle") : t("machineKeys.secret.issuedTitle");
  const masked = `${issued.key.prefix}${"•".repeat(24)}`;
  return (
    <Modal title={title} onClose={controller.dismissSecret} trapFocus locked wide>
      <div className="space-y-3 text-sm" data-new-secret>
        <p className="rounded-md bg-amber-50 px-3 py-2 text-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
          {t("machineKeys.secret.warning", { name: issued.key.name })}
        </p>
        {issued.previous && (
          <p className="text-neutral-600 dark:text-neutral-400">
            {issued.previous.endsAt
              ? t("machineKeys.secret.overlapUntil", { prefix: issued.previous.prefix, time: stamp(issued.previous.endsAt) })
              : t("machineKeys.secret.overlapNone", { prefix: issued.previous.prefix })}
          </p>
        )}
        <div>
          <span id="mk-secret-label" className="mb-1 block font-medium">
            {t("machineKeys.secret.label")}
          </span>
          {/* Not an input: password managers would offer to save it, and nothing here should be autofilled. */}
          <code
            aria-labelledby="mk-secret-label"
            className="block rounded border border-neutral-300 bg-white px-2 py-1.5 font-mono text-xs break-all select-all dark:border-neutral-700 dark:bg-neutral-900"
            data-secret
            data-revealed={issued.revealed}
          >
            {issued.revealed ? issued.secret : masked}
          </code>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="ghost"
            className="border border-neutral-200 dark:border-neutral-700"
            aria-pressed={issued.revealed}
            onClick={() => controller.reveal(!issued.revealed)}
          >
            {issued.revealed ? <EyeOff size={14} /> : <Eye size={14} />} {issued.revealed ? t("machineKeys.secret.hide") : t("machineKeys.secret.show")}
          </Button>
          <Button
            type="button"
            variant="ghost"
            className="border border-neutral-200 dark:border-neutral-700"
            onClick={() => void controller.copySecret()}
            data-copy-secret
          >
            {issued.copied ? <Check size={14} /> : <Copy size={14} />} {issued.copied ? t("tokens.copied") : t("tokens.copy")}
          </Button>
        </div>
        <div role="status" aria-live="polite">
          {issued.copyFailed && <p className="text-red-600">{t("machineKeys.secret.copyFailed")}</p>}
        </div>
        {issued.confirmingClose ? (
          <div role="alert" className="space-y-2 rounded-md border border-red-200 p-3 dark:border-red-900">
            <p>{t("machineKeys.secret.unsaved")}</p>
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="ghost" onClick={controller.keepSecret}>
                {t("common.back")}
              </Button>
              <Button type="button" variant="danger" onClick={controller.dismissSecret} data-close-anyway>
                {t("machineKeys.secret.closeAnyway")}
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex justify-end">
            <Button type="button" onClick={controller.dismissSecret} data-done>
              {t("machineKeys.secret.done")}
            </Button>
          </div>
        )}
      </div>
    </Modal>
  );
}
