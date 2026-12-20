import { useContext, useEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { LockKeyhole, X } from "lucide-react";
import { t } from "@nibloft/shared";
import { randomId } from "../lib/browser";
import { Button, Field, Select } from "../components/ui";
import {
  feedbackFileLimit,
  feedbackFileTypes,
  feedbackKey,
  feedbackParams,
  feedbackAccountRequest,
  FeedbackAccessContext,
  uploadFeedbackFile,
  useFeedbackQuery,
  validFeedbackFile,
  type BoardPage,
  type Submission,
} from "./api";
import type { PostLink } from "./lists";
import { FeedbackDialog, FeedbackError, FeedbackTextArea, feedbackLink, feedbackMuted } from "./ui";

export function FeedbackCompose({
  account,
  close,
  postLink,
  submitted,
}: {
  account: string;
  close: () => void;
  postLink: PostLink;
  submitted: (id: string) => void;
}) {
  const qc = useQueryClient();
  const access = useContext(FeedbackAccessContext);
  const [kind, setKind] = useState<Submission["kind"]>("feature");
  const [drafts, setDrafts] = useState({ feature: { title: "", body: "" }, bug: { title: "", body: "" } });
  const { title, body } = drafts[kind];
  const [files, setFiles] = useState<File[]>([]);
  const [fileError, setFileError] = useState(false);
  const [duplicateSearch, setDuplicateSearch] = useState("");
  const [keys, setKeys] = useState<Partial<Record<Submission["kind"], string>>>({});
  const uploaded = useRef(new Map<File, string>());
  const request = useRef<AbortController>(null);
  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    if (kind !== "feature") return;
    const timer = window.setTimeout(() => setDuplicateSearch(title.trim()), 340);
    return () => window.clearTimeout(timer);
  }, [kind, title]);
  const bodyLimit = kind === "bug" ? 3900 : 10000;
  const searchEnabled = kind === "feature" && title.trim().length >= 3 && title.trim() === duplicateSearch;
  const duplicates = useFeedbackQuery<BoardPage>(
    account,
    `/posts${feedbackParams({ q: searchEnabled ? duplicateSearch : undefined, limit: "5" })}`,
    searchEnabled,
  );
  const send = useMutation({
    mutationFn: async ({ key, signal }: { key: string; signal: AbortSignal }) => {
      const attachmentIds: string[] = [];
      if (kind === "bug") {
        for (const file of files) {
          let id = uploaded.current.get(file);
          if (!id) {
            const { attachment } = await uploadFeedbackFile(access, file, signal);
            id = attachment.id;
            uploaded.current.set(file, id);
          }
          attachmentIds.push(id);
        }
      }
      return feedbackAccountRequest<{ submission: Submission }>(access, "/submissions", {
        method: "POST",
        key,
        signal,
        body: { kind, title: title.trim(), body: body.trim(), attachmentIds },
      });
    },
  });
  function edit() {
    setKeys((previous) => ({ ...previous, [kind]: undefined }));
    send.reset();
  }
  return (
    <FeedbackDialog title={t("feedback.new")} close={close} locked={send.isPending}>
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (send.isPending || title.trim().length < 3 || !body.trim() || body.trim().length > bodyLimit) return;
          const actionKey = keys[kind] ?? randomId();
          setKeys((previous) => ({ ...previous, [kind]: actionKey }));
          request.current = new AbortController();
          send.mutate(
            { key: actionKey, signal: request.current.signal },
            {
              onSuccess: ({ submission }) => {
                void qc.invalidateQueries({ queryKey: feedbackKey(account, "/submissions") });
                qc.setQueryData(feedbackKey(account, `/submissions/${encodeURIComponent(submission.id)}`), { submission });
                submitted(submission.id);
              },
            },
          );
        }}
      >
        <fieldset disabled={send.isPending} className="min-w-0 space-y-4">
          <label className="grid gap-1 text-sm font-medium">
            {t("feedback.type")}
            <Select
              value={kind}
              onChange={(e) => {
                setKind(e.target.value === "bug" ? "bug" : "feature");
                send.reset();
              }}
            >
              <option value="feature">{t("feedback.feature")}</option>
              <option value="bug">{t("feedback.bug")}</option>
            </Select>
          </label>
          <p className={`flex items-start gap-2 ${feedbackMuted}`}>
            {kind === "bug" && <LockKeyhole size={15} className="mt-0.5 shrink-0" aria-hidden />}
            {t(kind === "bug" ? "feedback.privateHelp" : "feedback.publicHelp")}
          </p>
          <Field
            label={t("feedback.itemTitle")}
            value={title}
            onChange={(event) => {
              setDrafts({ ...drafts, [kind]: { title: event.target.value, body } });
              edit();
            }}
            required
            minLength={3}
            maxLength={120}
          />
          {searchEnabled && duplicates.data && duplicates.data.items.length > 0 && (
            <section aria-label={t("feedback.duplicates")} className="space-y-2 rounded-lg bg-neutral-100 p-3 dark:bg-neutral-800">
              <h3 className="text-sm font-semibold">{t("feedback.duplicates")}</h3>
              <p className={feedbackMuted}>{t("feedback.duplicatesHelp")}</p>
              <ul className="space-y-1">
                {duplicates.data.items.map((post) => (
                  <li key={post.id}>
                    <a
                      className={`inline-flex min-h-9 items-center text-sm wrap-anywhere ${feedbackLink}`}
                      href={postLink(post.id).pathname}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      {post.title}
                      <span className="sr-only"> {t("feedback.opensNewTab")}</span>
                    </a>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {searchEnabled && duplicates.isError && (
            <p className={feedbackMuted} role="status">
              {t("feedback.duplicatesUnavailable")}
            </p>
          )}
          <FeedbackTextArea
            label={t("feedback.description")}
            value={body}
            rows={6}
            onChange={(e) => {
              setDrafts({ ...drafts, [kind]: { title, body: e.target.value } });
              edit();
            }}
            required
            maxLength={bodyLimit}
          />
          {kind === "bug" && (
            <div className="space-y-2">
              <label className="block space-y-1 text-sm font-medium">
                <span>{t("feedback.attachments")}</span>
                <input
                  type="file"
                  accept={feedbackFileTypes.join(",")}
                  multiple
                  disabled={files.length >= feedbackFileLimit}
                  className="block max-w-full text-sm file:mr-3 file:rounded-md file:border-0 file:bg-neutral-100 file:px-3 file:py-2 dark:file:bg-neutral-800 dark:file:text-neutral-100"
                  onChange={(event) => {
                    const selected = Array.from(event.target.files ?? []);
                    const valid = selected.filter(validFeedbackFile);
                    setFileError(valid.length !== selected.length || files.length + valid.length > feedbackFileLimit);
                    setFiles([...files, ...valid].slice(0, feedbackFileLimit));
                    edit();
                    event.target.value = "";
                  }}
                />
              </label>
              <p className={feedbackMuted}>
                {t("feedback.fileLimits")} {t("feedback.filesPrivacy")}
              </p>
              {fileError && (
                <p role="alert" className="text-sm text-red-700 dark:text-red-300">
                  {t("feedback.fileRejected")}
                </p>
              )}
              <ul className="space-y-1">
                {files.map((file, index) => (
                  <li key={`${file.name}:${index}`} className="flex items-center justify-between gap-2 text-sm wrap-anywhere">
                    <span className="min-w-0">{file.name}</span>
                    <Button
                      type="button"
                      variant="ghost"
                      className="shrink-0"
                      onClick={() => {
                        setFiles(files.filter((_, n) => n !== index));
                        setFileError(false);
                        edit();
                      }}
                      aria-label={t("feedback.removeFile", { name: file.name })}
                    >
                      <X size={16} aria-hidden />
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" disabled={title.trim().length < 3 || !body.trim()}>
              {t("feedback.submit")}
            </Button>
            <Button type="button" variant="ghost" onClick={close}>
              {t("common.cancel")}
            </Button>
          </div>
        </fieldset>
        {send.isPending && (
          <p role="status" className={feedbackMuted}>
            {t("feedback.saving")}
          </p>
        )}
        <FeedbackError error={send.error} />
      </form>
    </FeedbackDialog>
  );
}
