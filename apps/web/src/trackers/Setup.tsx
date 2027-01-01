import { useId, useRef, useState, type ReactNode } from "react";
import { Link, useNavigate } from "react-router-dom";
import { t } from "@nibloft/shared";
import {
  DEFAULT_CHOICES,
  ESTIMATES,
  keyFromName,
  WAYS_OF_WORKING,
  type Estimate,
  type TrackerSetupInfo,
  type WayOfWorking,
} from "@nibloft/shared/tracker-setup";
import { projectKeySchema } from "@nibloft/shared/row-keys";
import type { NamedItems } from "@nibloft/shared/tracker-adopt";
import { lazyPart, LoadFailed, usePart } from "../components/LazyPart";
import { Button, CancelButton, ErrorText, Field, Modal, Select, useModalClose } from "../components/ui";
import { useWorkspacePolicy } from "../lib/client-policy";
import { useWorkspacePages, useWorkspaces } from "../lib/queries";
import { code } from "../lib/screens";
import { pageTitle } from "../lib/tree";
import { usePublicLink, useSetup, useSetupAccess, useSetups } from "./api";

const ADOPT = code(() => import("./Adopt"));
const AgreeToAccess = lazyPart(ADOPT, (m) => m.AgreeToAccess);

/** Setting up a tracker: the dialog that asks, and what there is to say of setups that stopped (apps/server/src/tracker-setup.ts). */

/** The button that opens the dialog, for owners of the space. */
export function SetUpTracker({ workspaceId, first }: { workspaceId: string; first: boolean }) {
  const [open, setOpen] = useState(false);
  const [way, setWay] = useState<Way>("new");
  const ways = <Ways way={way} onChange={setWay} />;
  return (
    <>
      <Button type="button" className="touch:min-h-11" onClick={() => setOpen(true)}>
        {t("trackerSetup.title")}
      </Button>
      {open && (
        <Modal title={t("trackerSetup.title")} onClose={() => setOpen(false)} trapFocus wide={way === "existing"}>
          {way === "new" ? (
            <Questions workspaceId={workspaceId} first={first} ways={ways} onClose={() => setOpen(false)} />
          ) : (
            <Existing workspaceId={workspaceId} ways={ways} onClose={() => setOpen(false)} />
          )}
        </Modal>
      )}
    </>
  );
}

/** Its code is loaded when it is chosen. Without it, the other way can still be taken. */
function Existing(props: { workspaceId: string; ways: ReactNode; onClose: () => void }) {
  const { module, failure, trying, retry } = usePart(ADOPT);
  if (module) return <module.Adopt {...props} />;
  return (
    <div className="space-y-4">
      {props.ways}
      {failure ? <LoadFailed failure={failure} trying={trying} onRetry={retry} /> : <p className="text-sm text-neutral-500">{t("common.loading")}</p>}
    </div>
  );
}

type Way = "new" | "existing";
const WAYS = { new: "adopt.wayNew", existing: "adopt.wayExisting" } as const;

/** New databases, or those that are there (Adopt.tsx). */
function Ways({ way, onChange }: { way: Way; onChange: (way: Way) => void }) {
  const name = useId();
  return (
    <fieldset data-setup-ways>
      <legend className={LABEL}>{t("adopt.way")}</legend>
      <div className="flex flex-wrap gap-x-5 gap-y-1">
        {(["new", "existing"] as const).map((option) => (
          <label key={option} className="flex cursor-pointer items-center gap-2 touch:min-h-11">
            <input type="radio" name={name} className="shrink-0 accent-blue-600" value={option} checked={way === option} onChange={() => onChange(option)} />
            {t(WAYS[option])}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

export const HELP = "mt-1 block text-xs text-neutral-500";
export const LABEL = "mb-1 block text-sm font-medium text-neutral-700 dark:text-neutral-300";

function Questions({ workspaceId, first, ways, onClose }: { workspaceId: string; first: boolean; ways: ReactNode; onClose: () => void }) {
  const close = useModalClose(onClose);
  const navigate = useNavigate();
  const ids = useId();
  const space = useWorkspaces().data?.find(({ id }) => id === workspaceId);
  const pages = (useWorkspacePages(workspaceId).data ?? []).filter(
    (page) => !page.parentId && page.kind === "page" && (page.pageType ?? "document") === "document",
  );
  // The first tracker of a space is most often that of the whole team: with its name, one click is enough.
  const [name, setName] = useState(first ? (space?.name ?? "") : "");
  const [project, setProject] = useState<string>();
  const [key, setKey] = useState<string>();
  const [way, setWay] = useState<WayOfWorking>("software");
  const [chosen, setChosen] = useState<Partial<(typeof DEFAULT_CHOICES)[WayOfWorking]>>({});
  const [parentId, setParentId] = useState("");
  const { start } = useSetup(workspaceId);
  // While the setup runs its own page comes up in the space: that is no place to choose, and would move the buttons.
  const [asked, setAsked] = useState(pages);
  const places = start.isPending ? asked : pages;

  // Below a page that is public with all its subpages, a tracker is, too.
  const link = usePublicLink(parentId);
  const linksOff = useWorkspacePolicy(workspaceId)?.features.publicLinks === false;
  const isPublic = !!parentId && !!link.data?.includeSubpages && !link.data.expired && !linksOff;

  // What nobody has answered follows from the answers before it.
  const projectName = project ?? name;
  const projectKey = (key ?? keyFromName(projectName)).toUpperCase();
  const keyFits = projectKeySchema.safeParse(projectKey).success;
  const choices = { ...DEFAULT_CHOICES[way], ...chosen };
  const answers = {
    name: name.trim(),
    project: { name: projectName.trim(), key: projectKey },
    way,
    ...choices,
    roadmap: choices.releases && choices.roadmap,
    parentId: parentId || null,
  };
  // Sent again after a lost connection, it is the same setup; with other answers it is another one.
  const sent = useRef({ text: "", id: "" });
  const submit = () => {
    const text = JSON.stringify(answers);
    setAsked(places);
    if (sent.current.text !== text) sent.current = { text, id: crypto.randomUUID() };
    start.mutate({ id: sent.current.id, kind: "new", answers }, { onSuccess: done });
  };
  const done = (setup: TrackerSetupInfo) => {
    if (setup.state !== "finished") return;
    close();
    navigate(`/page/${setup.opens}`);
  };

  if (start.data && start.data.state !== "finished") return <Stopped setup={start.data} workspaceId={workspaceId} onDone={done} onForgotten={close} />;
  return (
    <form
      className="space-y-4 text-sm"
      data-tracker-setup
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      {ways}
      <p className="text-neutral-600 dark:text-neutral-300">{t("trackerSetup.intro")}</p>
      <Field label={t("trackerSetup.name")} value={name} onChange={(e) => setName(e.target.value)} required maxLength={100} autoFocus />
      <div className="grid grid-cols-[1fr_7rem] gap-x-3">
        <Field label={t("trackerSetup.project")} value={projectName} onChange={(e) => setProject(e.target.value)} required maxLength={100} />
        <Field
          label={t("trackerSetup.key")}
          value={projectKey}
          onChange={(e) => setKey(e.target.value)}
          required
          maxLength={10}
          autoCapitalize="characters"
          autoComplete="off"
          aria-describedby={`${ids}-key`}
          aria-invalid={!!projectKey && !keyFits}
        />
        <span id={`${ids}-key`} className={`col-span-2 ${HELP} ${projectKey && !keyFits ? "text-red-600" : ""}`}>
          {projectKey && keyFits ? t("trackerSetup.keyHelp", { key: projectKey }) : t("trackerSetup.keyWrong")}
        </span>
      </div>
      <fieldset>
        <legend className={LABEL}>{t("trackerSetup.way")}</legend>
        <div className="grid gap-2 sm:grid-cols-3">
          {WAYS_OF_WORKING.map((option) => (
            <label
              key={option}
              className="flex cursor-pointer items-start gap-2 rounded-md border border-neutral-300 p-2 has-checked:border-blue-600 has-checked:bg-blue-50 has-focus-visible:ring-2 has-focus-visible:ring-blue-500 dark:border-neutral-700 dark:has-checked:bg-blue-950"
            >
              <input
                type="radio"
                name={`${ids}-way`}
                className="mt-0.5 shrink-0 accent-blue-600"
                value={option}
                checked={way === option}
                onChange={() => setWay(option)}
              />
              <span>
                <span className="block font-medium">{t(`trackerSetup.way.${option}`)}</span>
                <span className="block text-xs text-neutral-500">{t(`trackerSetup.wayHelp.${option}`)}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      <label className="block">
        <span className={LABEL}>{t("trackerSetup.estimate")}</span>
        <Select className="w-full touch:min-h-11" value={choices.estimate} onChange={(e) => setChosen({ ...chosen, estimate: e.target.value as Estimate })}>
          {ESTIMATES.map((option) => (
            <option key={option} value={option}>
              {t(`trackerSetup.estimate.${option}`)}
            </option>
          ))}
        </Select>
      </label>
      <div className="space-y-2">
        <Check label={t("trackerSetup.sprints")} checked={choices.sprints} onChange={(sprints) => setChosen({ ...chosen, sprints })} />
        <Check label={t("trackerSetup.releases")} checked={choices.releases} onChange={(releases) => setChosen({ ...chosen, releases })} />
        {choices.releases && (
          <Check
            label={t("trackerSetup.roadmap")}
            help={t(isPublic ? "trackerSetup.roadmapHelpPublic" : "trackerSetup.roadmapHelp")}
            checked={choices.roadmap}
            onChange={(roadmap) => setChosen({ ...chosen, roadmap })}
          />
        )}
      </div>
      {places.length > 0 && (
        <label className="block">
          <span className={LABEL}>{t("trackerSetup.place")}</span>
          <Select className="w-full touch:min-h-11" value={parentId} onChange={(e) => setParentId(e.target.value)}>
            <option value="">{t("trackerSetup.placeTop")}</option>
            {places.map(({ id, title }) => (
              <option key={id} value={id}>
                {pageTitle(title)}
              </option>
            ))}
          </Select>
          {parentId && !isPublic && <span className={HELP}>{t("trackerSetup.placeHelp")}</span>}
        </label>
      )}
      <div role="status">
        {isPublic && (
          <p className="rounded-md border border-amber-300 bg-amber-50 p-2 text-xs dark:border-amber-800 dark:bg-amber-950" data-public-place>
            {t("trackerSetup.placePublic")}
          </p>
        )}
      </div>
      <div role="alert">
        <ErrorText error={start.error} />
      </div>
      <div className="flex flex-wrap justify-end gap-2">
        <CancelButton onClose={onClose} />
        <Button type="submit" disabled={start.isPending || link.isLoading || !name.trim() || !projectName.trim() || !keyFits}>
          {t(start.isPending ? "trackerSetup.working" : "trackerSetup.start")}
        </Button>
      </div>
    </form>
  );
}

export function Check({ label, help, checked, onChange }: { label: string; help?: string; checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <label className="flex items-start gap-2 touch:min-h-11">
      <input type="checkbox" className="mt-0.5 h-4 w-4 shrink-0 accent-blue-600" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>
        {label}
        {help && checked && <span className="block text-xs text-neutral-500">{help}</span>}
      </span>
    </label>
  );
}

/** A setup that stopped: where, why, and the two ways on. */
export function Stopped({
  setup,
  workspaceId,
  onDone,
  onForgotten,
}: {
  setup: TrackerSetupInfo;
  workspaceId: string;
  onDone: (setup: TrackerSetupInfo) => void;
  onForgotten?: () => void;
}) {
  const { goOn, forget } = useSetup(workspaceId);
  const now = goOn.data ?? setup;
  const step = now.failed?.step ?? now.steps.find(({ state }) => state === "waiting")?.name;
  const pending = goOn.isPending || forget.isPending;
  // Not the callbacks of `mutate`: this card is gone once the list is read again, and they with it. An error is shown from the mutation.
  const then = <T,>(request: Promise<T>, next?: (answer: T) => void) => void request.then(next, () => {});
  return (
    <div
      className="space-y-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm dark:border-amber-800 dark:bg-amber-950"
      role="status"
      data-stopped-setup={setup.id}
    >
      <p className="font-medium">{t("trackerSetup.unfinished", { name: now.name })}</p>
      {step && <p>{t("trackerSetup.stoppedAt", { step: t(`trackerSetup.step.${step}`) })}</p>}
      {now.failed && <p>{now.failed.message}</p>}
      <ErrorText error={goOn.error ?? forget.error} />
      <div className="flex flex-wrap gap-2">
        <Button type="button" disabled={pending} onClick={() => then(goOn.mutateAsync({ id: setup.id }), onDone)}>
          {t(goOn.isPending ? "trackerSetup.working" : "trackerSetup.continue")}
        </Button>
        <Button
          type="button"
          variant="ghost"
          disabled={pending}
          onClick={() => confirm(t("trackerSetup.confirmForget", { name: now.name })) && then(forget.mutateAsync(setup.id), onForgotten)}
        >
          {t("trackerSetup.forget")}
        </Button>
      </div>
    </div>
  );
}

/** Items by name, each a link to its page. */
export function Items({ items: { total, rows } }: { items: NamedItems }) {
  return (
    <>
      <ul className="list-inside list-disc">
        {rows.map(({ id, title }) => (
          <li key={id}>
            <Link to={`/page/${id}`} className="underline">
              {pageTitle(title)}
            </Link>
          </li>
        ))}
      </ul>
      {total > rows.length && <p>{t("adopt.andMore", { count: total - rows.length })}</p>}
    </>
  );
}

/** A setup that is finished and has left some items as they were. */
export function Left({ setup: { name, left }, onOpen }: { setup: TrackerSetupInfo; onOpen: () => void }) {
  return (
    <div className="space-y-2 text-sm" role="status" data-setup-left>
      <p>{t("adopt.left", { name, count: left!.total })}</p>
      <Items items={left!} />
      <p>{t("adopt.leftHow")}</p>
      <Button type="button" onClick={onOpen}>
        {t("common.open")}
      </Button>
    </div>
  );
}

/** What the setups of a space have left: those that stopped, and a step that this server can do only now. */
export function Setups({ workspaceId }: { workspaceId: string }) {
  const navigate = useNavigate();
  const { data: setups } = useSetups(workspaceId, true);
  // One that somebody's request is at right now is no business of this screen: it will be finished, or stopped, in a moment.
  const left = setups?.filter(({ state }) => state !== "running") ?? [];
  const [finished, setFinished] = useState<TrackerSetupInfo>();
  const done = (setup: TrackerSetupInfo) => {
    if (setup.state !== "finished") return;
    if (setup.left) setFinished(setup);
    else navigate(`/page/${setup.opens}`);
  };
  return (
    <>
      {finished && <Left setup={finished} onOpen={() => navigate(`/page/${finished.opens}`)} />}
      {left.map((setup) =>
        setup.state === "stopped" ? (
          <Stopped key={setup.id} setup={setup} workspaceId={workspaceId} onDone={done} />
        ) : (
          <Offer key={setup.id} setup={setup} workspaceId={workspaceId} />
        ),
      )}
    </>
  );
}

function Offer({ setup, workspaceId }: { setup: TrackerSetupInfo; workspaceId: string }) {
  const { goOn } = useSetup(workspaceId);
  if (setup.offers.includes("assign"))
    return (
      <div className="space-y-2 rounded-md border border-neutral-200 p-3 text-sm dark:border-neutral-800" data-setup-assign={setup.id}>
        {setup.left && <p>{t("adopt.offerLeft", { name: setup.name, count: setup.left.total })}</p>}
        {goOn.data?.failed && <ErrorText error={goOn.data.failed.message} />}
        <ErrorText error={goOn.error} />
        <Button type="button" variant="ghost" disabled={goOn.isPending} onClick={() => goOn.mutate({ id: setup.id })}>
          {t("adopt.offerLeftAccept")}
        </Button>
      </div>
    );
  return (
    <div className="space-y-2 rounded-md border border-neutral-200 p-3 text-sm dark:border-neutral-800" data-setup-offer={setup.id}>
      <p>{t("trackerSetup.offer", { name: setup.name })}</p>
      {goOn.data?.failed && <ErrorText error={goOn.data.failed.message} />}
      <ErrorText error={goOn.error} />
      {setup.kind === "adopt" ? (
        <WithList setup={setup} goOn={goOn} />
      ) : (
        <Button type="button" variant="ghost" disabled={goOn.isPending} onClick={() => goOn.mutate({ id: setup.id })}>
          {t("trackerSetup.offerAccept")}
        </Button>
      )}
    </div>
  );
}

/** Databases that were there may have projects that people have: they are named first. */
function WithList({ setup: { id }, goOn }: { setup: TrackerSetupInfo; goOn: ReturnType<typeof useSetup>["goOn"] }) {
  const { data: access, isFetching, error } = useSetupAccess(id);
  return (
    <>
      <ErrorText error={error} />
      {access && (
        <AgreeToAccess
          access={access}
          // Still offered after they agreed: somebody was added or taken away meanwhile, and the list is the new one.
          isChanged={!!goOn.data?.offers.includes("sharing")}
          disabled={goOn.isPending || isFetching}
          onAgree={() => goOn.mutate({ id, seen: access.fingerprint })}
        />
      )}
    </>
  );
}
