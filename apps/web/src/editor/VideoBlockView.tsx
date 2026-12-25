import { useState, type FormEvent } from "react";
import { NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import { Film, Upload } from "lucide-react";
import { safeHref, t, VIDEO_PROVIDER_NAMES, videoSource } from "@nibloft/shared";
import { useBranding } from "../lib/branding";
import { pickFiles } from "./upload";
import { UploadRecoveryActions, useUploadRecovery, useUploadState } from "./UploadRecovery";

/** Players get a sandbox: their own scripts and full screen, nothing on this site. */
const SANDBOX = "allow-scripts allow-same-origin allow-presentation allow-popups";
const ALLOW = "accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; fullscreen";

/** A video: a site's player (YouTube, Vimeo…) or a video file. Empty, it asks for a link or a file. */
export function VideoBlockView({ node, updateAttributes, deleteNode, editor, extension, selected, getPos }: NodeViewProps) {
  const pageId = (extension.options as { pageId: string | null }).pageId;
  const editable = editor.isEditable;
  const src = (node.attrs.src as string | null) ?? "";
  const { peertubeOrigins } = useBranding();
  const source = videoSource(src, window.location.hostname, peertubeOrigins);
  const fallbackHref = safeHref(src);
  const [value, setValue] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const recovery = useUploadRecovery(pageId, editable && !source, src);
  const { busy: uploading, count: refused, locked, checking } = useUploadState(recovery);

  function submit(e: FormEvent) {
    e.preventDefault();
    const input = (value ?? src).trim();
    if (!videoSource(input, window.location.hostname, peertubeOrigins)) return setError(t("video.unsupported"));
    updateAttributes({ src: input });
    setValue(null);
  }

  function upload() {
    setError(null);
    void recovery?.start(() => pickFiles("video/mp4,video/webm,video/ogg,video/quicktime", false), {
      valid: () => {
        if (editor.isDestroyed || !editor.isEditable) return false;
        const pos = getPos();
        const current = pos === undefined ? null : editor.state.doc.nodeAt(pos);
        return current?.type === node.type && (current.attrs.src ?? "") === src;
      },
      apply: ([up]) => {
        if (!up) return;
        updateAttributes({ src: up.url });
        setValue(null);
      },
    });
  }

  const frame = `video-block my-2 overflow-hidden rounded-lg ${selected ? "ring-2 ring-blue-400" : ""}`;

  if (source?.kind === "player") {
    return (
      <NodeViewWrapper className={frame} contentEditable={false} data-video="">
        <div className="relative w-full bg-black" style={{ aspectRatio: "16 / 9" }}>
          <iframe
            src={source.embedUrl}
            title={VIDEO_PROVIDER_NAMES[source.provider]}
            className="absolute inset-0 h-full w-full border-0"
            allow={ALLOW}
            allowFullScreen
            sandbox={SANDBOX}
            referrerPolicy={source.provider === "peertube" ? "no-referrer" : "strict-origin-when-cross-origin"}
            loading="lazy"
          />
        </div>
      </NodeViewWrapper>
    );
  }
  if (source?.kind === "file") {
    return (
      <NodeViewWrapper className={frame} contentEditable={false} data-video="">
        <video src={source.url} controls preload="metadata" className="block max-h-[70vh] w-full bg-black" />
      </NodeViewWrapper>
    );
  }

  // No video yet, or an address that isn't one.
  return (
    <NodeViewWrapper className="video-block my-2" contentEditable={false} data-video="">
      <div
        className={`rounded-lg border border-neutral-200 bg-neutral-50 p-3 dark:border-neutral-800 dark:bg-neutral-900 ${selected ? "ring-2 ring-blue-400" : ""}`}
      >
        {fallbackHref && !editable ? (
          <a href={fallbackHref} target="_blank" rel="noopener noreferrer nofollow" className="text-sm underline">
            {src}
          </a>
        ) : !editable ? (
          <span className="flex items-center gap-2 text-sm text-neutral-500">
            <Film size={16} /> {t("video.title")}
          </span>
        ) : (
          <form onSubmit={submit} className="flex flex-wrap items-center gap-2">
            <Film size={16} className="shrink-0 text-neutral-500" />
            <input
              autoFocus={!src}
              value={value ?? src}
              onChange={(e) => {
                setValue(e.target.value);
                setError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape" && !src && !value) deleteNode();
              }}
              placeholder={t("video.placeholder")}
              aria-label={t("video.placeholder")}
              className="min-w-0 flex-1 rounded-md border border-neutral-300 bg-white px-2 py-1.5 text-sm outline-none focus:border-neutral-500 dark:border-neutral-700 dark:bg-neutral-800"
            />
            <button
              type="submit"
              className="rounded-md bg-neutral-900 px-3 py-1.5 text-sm font-medium text-white hover:bg-neutral-700 dark:bg-white dark:text-neutral-900"
            >
              {t("video.embed")}
            </button>
            {pageId && (
              <button
                type="button"
                onClick={upload}
                disabled={!recovery || uploading || !!refused || locked || checking}
                className="flex items-center gap-1 rounded-md px-2 py-1.5 text-sm text-neutral-600 hover:bg-neutral-200 disabled:opacity-50 dark:text-neutral-300 dark:hover:bg-neutral-800"
              >
                <Upload size={14} /> {uploading ? t("video.uploading") : t("video.upload")}
              </button>
            )}
          </form>
        )}
        {editable && <UploadRecoveryActions recovery={recovery} />}
        {(error || (src && editable)) && <p className="mt-2 text-xs text-red-600">{error ?? t("video.unsupported")}</p>}
        {editable && <p className="mt-2 text-xs text-neutral-500">{t("video.help")}</p>}
      </div>
    </NodeViewWrapper>
  );
}
