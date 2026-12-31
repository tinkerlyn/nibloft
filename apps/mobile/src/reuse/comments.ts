/** What writes a comment with formatting. Apart from `personal.ts`, which the whole app loads: only an open discussion needs it. */
export {
  CommentEditing,
  type CommentActive,
  type CommentEditingOptions,
  type CommentFormatting,
  type CommentLine,
  type CommentMark,
  type CommentRange,
  type CopiedNodes,
} from "@nibloft/document-model/comment";
export { commentOf, documentOf, type CommentNode } from "@nibloft/shared/comment-document";
export { addressesIn, commentHref, commentPageId, filesPlacedIn, isCommentPageId, writeComment, type CommentText } from "@nibloft/shared/comment-format";
