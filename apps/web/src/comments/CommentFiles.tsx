import { FileText } from "lucide-react";
import { isCommentPicture, t, type CommentFile } from "@nibloft/shared";
import { openImageViewer } from "../editor/imageViewer";
import { formatSize } from "../editor/nodes";

/** How high a picture is in a comment, in rem. A click shows it whole. */
const HEIGHT = 18;

/**
 * A picture or a file of a comment. `files`: all of the comment, of which the viewer shows the pictures. A file that isn't a
 * picture can only be saved: nothing in it is opened here.
 */
export function ShownFile({ file, files }: { file: CommentFile; files: CommentFile[] }) {
  const { filename, url, size, width, height } = file;
  if (!isCommentPicture(file))
    return (
      <a href={`${url}?download`} download={filename} title={t("pageFiles.download", { name: filename })} className="nt-comment-file" data-comment-file>
        <FileText size={14} aria-hidden />
        <span className="truncate">{filename}</span>
        <span className="nt-comment-file-size">{formatSize(size)}</span>
      </a>
    );
  const show = () => {
    const pictures = files.filter(isCommentPicture);
    openImageViewer(
      pictures.map(({ url, filename }) => ({ src: `${url}?w=1920`, alt: filename })),
      pictures.indexOf(file),
    );
  };
  return (
    <button type="button" onClick={show} className="nt-comment-picture" data-comment-file>
      <img
        src={`${url}?w=640`}
        alt={filename}
        loading="lazy"
        draggable={false}
        // Its place is there before the picture is, so that what is read doesn't move.
        style={width && height ? { aspectRatio: `${width} / ${height}`, width: `min(100%, ${width}px, ${((HEIGHT * width) / height).toFixed(2)}rem)` } : undefined}
      />
    </button>
  );
}

/** Those without a place in the text of the comment. */
export function FilesUnder({ files, placed }: { files: CommentFile[]; placed: string[] }) {
  const rest = files.filter(({ id }) => !placed.includes(id));
  if (!rest.length) return null;
  return (
    <div className="nt-comment-files">
      {rest.map((file) => (
        <ShownFile key={file.id} file={file} files={files} />
      ))}
    </div>
  );
}
