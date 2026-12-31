import * as Y from "yjs";
import type { Describe } from "../../document/edit/adapter";
import { copyRules } from "../../document/edit/copying";
import { documentDescriber, type DescribeOptions } from "../../document/edit/describe";
import { filesPlacedIn, type CommentText } from "../../reuse/comments";
import type { CommentFile } from "../../reuse/personal";
import type { CommentLinks } from "../FormattedComment";
import { CommentDraft, type DraftStart } from "./draft";

/** How the drafts of a page call what they name: as it is now, also in a draft that was begun in another language. */
export type DraftNames = Required<Pick<DescribeOptions, "t" | "locale">> & Pick<DescribeOptions, "dateOrder"> & Pick<CommentLinks, "title" | "item">;

/** `files` is every file that is in it or was: taking one out can be undone. Without it, this server takes no files from here. */
export type CommentRecord = { draft: CommentDraft; expectedBody?: string; files?: Map<string, CommentFile> };

/** What is being written on one page, by its thread, or by the comment that is changed. It stays while the app runs. */
export class CommentDrafts {
  private readonly drafts = new Map<string, CommentRecord>();
  /** Each draft has a field of its own. */
  private readonly numbers = new WeakMap<CommentDraft, number>();
  private count = 0;
  private names?: DraftNames;
  private readonly describe = documentDescriber(new Y.Doc(), {
    t: (key) => this.names!.t(key),
    pageTitle: (id) => this.names!.title(id),
    pageItem: (id) => this.names!.item(id),
  });

  constructor(
    private readonly account: {
      issuer: string;
      pageId: string;
      formatting(): boolean;
      /** Whether the server takes a comment's files from this iPad. */
      files(): boolean;
      pageOfKey(key: string): Promise<string | null | undefined>;
      /** Files that no draft has any more. Those of a comment that was sent are its own by then. */
      forget(files: readonly string[]): void;
    },
  ) {}

  /** Before anything is drawn: what a page is called may have changed, or the language. */
  name(names: DraftNames) {
    this.names = names;
  }

  get(key: string) {
    return this.drafts.get(key);
  }

  /** Whether something was written there that isn't sent. */
  has(key: string): boolean {
    const found = this.drafts.get(key);
    if (!found) return false;
    const { empty, adding } = found.draft.state();
    return adding || (found.expectedBody === undefined ? !empty : found.draft.changed);
  }

  /** The draft of a new comment, or of an answer. */
  open(key: string) {
    return this.drafts.get(key) ?? this.begin(key);
  }

  /** A comment that is changed. What was already written for it stays, with the text it was written against. */
  edit(key: string, comment: DraftStart["comment"], names: DraftStart["names"], files: readonly CommentFile[] = []) {
    if (this.has(key)) return;
    const placed = filesPlacedIn(comment);
    this.begin(key, { comment, names, ...(this.account.files() && { files: files.map(({ id }) => id).filter((id) => !placed.includes(id)) }) }, files);
  }

  number(draft: CommentDraft): number {
    return this.numbers.get(draft)!;
  }

  /**
   * The draft as it was at `version` is on its way, as this text with these files. It ends with that, unless something was written
   * since: this isn't in what was sent, so the draft stays, and saves an edit over the one that was sent. The files of a new comment
   * have gone with it. Whether it stays.
   */
  sent(key: string, record: CommentRecord, version: object, { body, files = [] }: { body: string; files?: readonly string[] }): boolean {
    if (this.drafts.get(key) !== record) return false;
    if (record.draft.version === version) {
      this.delete(key);
      return false;
    }
    if (record.expectedBody !== undefined) {
      record.expectedBody = body;
      record.draft.startAt(version);
      return true;
    }
    for (const id of files) {
      record.draft.removeFile(id);
      record.files?.delete(id);
    }
    if (this.has(key)) return true;
    this.delete(key);
    return false;
  }

  /** Files that are kept for it now, put where its caret is. Nobody is writing it any more when it was left while they were copied. */
  addFiles(record: CommentRecord, files: readonly CommentFile[]) {
    if (![...this.drafts.values()].includes(record)) return this.account.forget(files.map(({ id }) => id));
    for (const file of files) record.files?.set(file.id, file);
    record.draft.addFiles(files.map(({ id }) => id));
  }

  /** The files that go with it as it is now, in the order of its text. Undefined where nothing is to be said of any. */
  filesOf({ files }: CommentRecord, comment: CommentText): string[] | undefined {
    return files?.size ? filesPlacedIn(comment).filter((id) => files.has(id)) : undefined;
  }

  delete(key: string) {
    const files = [...(this.drafts.get(key)?.files?.keys() ?? [])];
    this.drafts.delete(key);
    if (files.length) this.account.forget(files);
  }

  private begin(key: string, start?: DraftStart, known: readonly CommentFile[] = []) {
    const files = new Map(known.map((file) => [file.id, file]));
    const { issuer, pageId } = this.account;
    const draft = new CommentDraft(
      {
        issuer,
        formatting: this.account.formatting(),
        label: (name, attrs) => {
          if (name === "commentFile") return { kind: "known", label: `📎 ${files.get(String(attrs.key))?.filename ?? ""}`.trim() };
          const inline = { name, attrs } as Parameters<Describe["atom"]>[0];
          return { kind: "known", label: this.describe.atom(inline), ...this.describe.link?.(inline) };
        },
        copying: copyRules(this.describe, { issuer, pageTitle: (id) => this.names!.title(id) }),
        pageOf: async (key) => {
          const found = await this.account.pageOfKey(key);
          return found === pageId ? null : found;
        },
      },
      start,
    );
    const record: CommentRecord = {
      draft,
      ...(start && { expectedBody: start.comment.body }),
      ...(this.account.files() && draft.state().formatting && { files }),
    };
    this.numbers.set(draft, ++this.count);
    this.drafts.set(key, record);
    return record;
  }
}
