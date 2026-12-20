import type { SurfaceInkSync } from "../sync/surface";
import { newUuid } from "../sync/uuid";
import { TextRefused, textMutations, type TextGesture, type TextIntent } from "./text";

/**
 * Undo and redo of the text gestures made on this iPad on one sheet or board, in Text mode (the browser's
 * history.ts does the same for a board's objects). Every step is a new revision-checked gesture journalled like any
 * other: it applies only while the text is still as the gesture left it (`expectRev`), a deleted text comes back under
 * a fresh ID, and a step that no longer applies is dropped with a message. As in the browser's entries.ts, a step that
 * applied puts the text back as it was before the gesture, at a newer revision (or ID): older steps, which expect the
 * text as it was then, find it there, so undoing several gestures in a row walks back through all of them. The
 * drawing's own undo (the tool picker, ⌘Z on the canvas) keeps covering ink only, exactly as before.
 */
export class TextHistory {
  private undos: TextIntent[] = [];
  private redos: TextIntent[] = [];
  private listeners = new Set<() => void>();
  /** Where a text as it was at a revision is now: `id@rev` to the ID and revision that hold that state. */
  private links = new Map<string, { id: string; rev: number }>();

  private resolve(id: string, rev: number) {
    let at = { id, rev };
    for (let next = this.links.get(`${at.id}@${at.rev}`); next; next = this.links.get(`${at.id}@${at.rev}`)) at = next;
    return at;
  }

  get canUndo() {
    return this.undos.length > 0;
  }
  get canRedo() {
    return this.redos.length > 0;
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  private changed() {
    for (const listener of this.listeners) listener();
  }

  /** A new gesture was journalled: its inverse can be undone, and redo starts over. */
  record(gesture: TextGesture) {
    if (!gesture.inverse) return;
    this.undos.push(gesture.inverse);
    this.redos = [];
    this.changed();
  }

  undo(engine: SurfaceInkSync, scopeId: string) {
    return this.step(engine, scopeId, this.undos, this.redos);
  }

  redo(engine: SurfaceInkSync, scopeId: string) {
    return this.step(engine, scopeId, this.redos, this.undos);
  }

  /** Runs the newest step of `from`; its own inverse goes to `to`. A step that no longer applies is dropped. */
  private async step(engine: SurfaceInkSync, scopeId: string, from: TextIntent[], to: TextIntent[]): Promise<(TextGesture & { opId?: string }) | undefined> {
    const intent = from.pop();
    this.changed();
    if (!intent) return undefined;
    let fresh: TextIntent = intent;
    if (intent.type === "restore") fresh = { ...intent, id: newUuid() };
    else if ((intent.type === "patch" || intent.type === "delete") && intent.expectRev !== undefined) {
      const at = this.resolve(intent.id, intent.expectRev);
      fresh = { ...intent, id: at.id, expectRev: at.rev };
    }
    try {
      const gesture = await engine.commitObjects(scopeId, (view) => textMutations(view, scopeId, fresh));
      if (gesture.mutations.length) {
        // Every text gesture is one revision: what came before it (expectRev - 1) is now the revision this step left.
        if (intent.type === "patch" && fresh.type === "patch") this.links.set(`${intent.id}@${intent.expectRev - 1}`, { id: fresh.id, rev: fresh.expectRev + 1 });
        else if (fresh.type === "restore" && fresh.was) this.links.set(`${fresh.was.id}@${fresh.was.rev}`, { id: fresh.id, rev: 1 });
        if (gesture.inverse) to.push(gesture.inverse);
      }
      this.changed();
      return gesture;
    } catch (error) {
      this.changed();
      if (error instanceof TextRefused && (error.reason === "changed" || error.reason === "gone")) throw new TextRefused("changed", "whiteboard.undoDropped");
      throw error;
    }
  }
}

/**
 * The text history of one sheet or board, kept as long as its engine: an engine belongs to one account and one
 * page, so another account on the same page (an account switch) starts with nothing to undo and never takes back
 * the first account's gestures under its own name.
 */
const histories = new WeakMap<SurfaceInkSync, Map<string, TextHistory>>();
export function textHistoryFor(engine: SurfaceInkSync, scopeId: string): TextHistory {
  let scopes = histories.get(engine);
  if (!scopes) histories.set(engine, (scopes = new Map()));
  let found = scopes.get(scopeId);
  if (!found) scopes.set(scopeId, (found = new TextHistory()));
  return found;
}
