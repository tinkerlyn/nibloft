import * as Y from "yjs";
import type { Describe } from "../../document/edit/adapter";
import { copyRules } from "../../document/edit/copying";
import { documentDescriber, type DescribeOptions } from "../../document/edit/describe";
import type { CommentFile } from "../../reuse/personal";
import type { CommentLinks } from "../FormattedComment";
import { CommentDraft, type DraftStart } from "./draft";

/** How the drafts of a page call what they name: as it is now, also in a draft that was begun in another language. */
export type DraftNames = Required<Pick<DescribeOptions, "t" | "locale">> & Pick<DescribeOptions, "dateOrder"> & Pick<CommentLinks, "title" | "item">;

type CommentRecord = { draft: CommentDraft; expectedBody?: string };

/** What is being written on one page, by its thread, or by the comment that is changed. It stays while the app runs. */
export class CommentDrafts {
  private readonly drafts = new Map<string, CommentRecord>();
  /** Each draft has a field of its own. */
  private readonly numbers = new WeakMap<CommentDraft, number>();
  private count = 0;
  private names?: DraftNames;
  /** Those of files that a comment being changed has in its text. */
  private readonly files = new Map<string, string>();
  private readonly describe = documentDescriber(new Y.Doc(), {
    t: (key) => this.names!.t(key),
    pageTitle: (id) => this.names!.title(id),
    pageItem: (id) => this.names!.item(id),
  });

  constructor(
    private readonly account: { issuer: string; pageId: string; formatting(): boolean; pageOfKey(key: string): Promise<string | null | undefined> },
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
    return !!found && (found.expectedBody === undefined ? !found.draft.state().empty : found.draft.changed);
  }

  /** The draft of a new comment, or of an answer. */
  open(key: string) {
    return this.drafts.get(key) ?? this.begin(key);
  }

  /** A comment that is changed. What was already written for it stays, with the text it was written against. */
  edit(key: string, comment: DraftStart["comment"], names: DraftStart["names"], files: readonly CommentFile[] = []) {
    if (this.drafts.get(key)?.draft.changed) return;
    for (const { id, filename } of files) this.files.set(id, filename);
    this.begin(key, { comment, names });
  }

  number(draft: CommentDraft): number {
    return this.numbers.get(draft)!;
  }

  /**
   * The draft as it was at `version` is on its way as `body`. It ends with that, unless something was written since: this isn't in
   * what was sent, so the draft stays, and saves an edit over the one that was sent. Whether it stays.
   */
  sent(key: string, record: CommentRecord, version: object, body: string): boolean {
    if (this.drafts.get(key) !== record) return false;
    if (record.draft.version === version) {
      this.delete(key);
      return false;
    }
    if (record.expectedBody !== undefined) {
      record.expectedBody = body;
      record.draft.startAt(version);
    }
    return true;
  }

  delete(key: string) {
    this.drafts.delete(key);
  }

  private begin(key: string, start?: DraftStart) {
    const { issuer, pageId } = this.account;
    const draft = new CommentDraft(
      {
        issuer,
        formatting: this.account.formatting(),
        label: (name, attrs) => {
          if (name === "commentFile") return { kind: "known", label: `📎 ${this.files.get(String(attrs.key)) ?? ""}`.trim() };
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
    const record: CommentRecord = { draft, ...(start && { expectedBody: start.comment.body }) };
    this.numbers.set(draft, ++this.count);
    this.drafts.set(key, record);
    return record;
  }
}
