import type { Editor, EditorEvents } from "@tiptap/core";
import { storageChanged } from "../lib/client-policy";
import { type UploadedFile, type UploadRecovery, type UploadSelection, type UploadTarget } from "./upload-recovery";

export { createUploadRecovery, type UploadedFile, type UploadRecovery } from "./upload-recovery";

const DISPLAYABLE_IMAGES = /^image\/(png|jpeg|gif|webp|avif)$/;
const PLAYABLE_VIDEOS = /^video\/(mp4|webm)$/;

function uploadedContent(up: UploadedFile) {
  const node = DISPLAYABLE_IMAGES.test(up.mimeType)
    ? { type: "image", attrs: { src: up.url, alt: up.filename } }
    : PLAYABLE_VIDEOS.test(up.mimeType)
      ? { type: "video", attrs: { src: up.url } }
      : { type: "fileAttachment", attrs: { url: up.url, name: up.filename, size: up.size, mimeType: up.mimeType } };
  // A paragraph after the block keeps the cursor out of it, so typing does not replace it.
  return [node, { type: "paragraph" }];
}

/** Inserts an attached file at `pos` (or the cursor). */
export function insertUploaded(editor: Editor, up: UploadedFile, pos?: number) {
  const content = uploadedContent(up);
  if (pos !== undefined) editor.chain().focus().insertContentAt(pos, content).run();
  else editor.chain().focus().insertContent(content).run();
}

export const editorUploads = new WeakMap<Editor, { pageId: string; recovery: UploadRecovery }>();

/** Follow the requested insertion point while the user continues editing. */
export function documentUploadTarget(editor: Editor, valid: () => boolean, pos?: number): UploadTarget {
  let at = pos ?? editor.state.selection.from;
  let anchorRemoved = false;
  let inserting = false;
  const onTransaction = ({ transaction }: EditorEvents["transaction"]) => {
    const mapped = transaction.mapping.mapResult(at);
    at = mapped.pos;
    if (mapped.deletedAcross && !inserting) anchorRemoved = true;
  };
  editor.on("transaction", onTransaction);
  return {
    valid: () => !anchorRemoved && editor.isEditable && !editor.isDestroyed && valid(),
    apply: (uploaded) => {
      inserting = true;
      try {
        return editor.commands.insertContentAt(at, uploaded.flatMap(uploadedContent));
      } finally {
        inserting = false;
      }
    },
    cleanup: () => editor.off("transaction", onTransaction),
  };
}

export async function insertFiles(editor: Editor, pageId: string, files: UploadSelection, pos?: number) {
  const scope = editorUploads.get(editor);
  if (scope?.pageId !== pageId || !editor.isEditable || editor.isDestroyed) return;
  await scope.recovery.start(
    files,
    documentUploadTarget(editor, () => editorUploads.get(editor) === scope, pos),
  );
}

export function pickFiles(accept: string, multiple = true): Promise<File[]> {
  void storageChanged();
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = accept;
    input.multiple = multiple;
    input.onchange = () => resolve(Array.from(input.files ?? []));
    input.oncancel = () => resolve([]);
    input.click();
  });
}
