import type { SurfaceInkSync } from "../sync/surface";
import { newUuid } from "../sync/uuid";
import { TextRefused, textMutations, type TextGesture, type TextIntent } from "./text";

/**
 * Undo and redo of the text gestures made on this iPad on one sheet or board, in Text mode (the browser's
 * history.ts does the same for a board's objects). Every step is a new revision-checked gesture journalled like any
 * other: it applies only while the text is still as the gesture left it (`expectRev`), a deleted text comes back under
 * a fresh ID, and a step that no longer applies is dropped with a message. The drawing's own undo (the tool picker,
 * ⌘Z on the canvas) keeps covering ink only, exactly as before.
 */
export class TextHistory {
  private undos: TextIntent[] = [];
  private redos: TextIntent[] = [];
  private listeners = new Set<() => void>();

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
    const fresh: TextIntent = intent.type === "restore" ? { ...intent, id: newUuid() } : intent;
    try {
      const gesture = await engine.commitObjects(scopeId, (view) => textMutations(view, scopeId, fresh));
      if (gesture.mutations.length && gesture.inverse) to.push(gesture.inverse);
      this.changed();
      return gesture;
    } catch (error) {
      this.changed();
      if (error instanceof TextRefused && (error.reason === "changed" || error.reason === "gone")) throw new TextRefused("changed", "whiteboard.undoDropped");
      throw error;
    }
  }
}
