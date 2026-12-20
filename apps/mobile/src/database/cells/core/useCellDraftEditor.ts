import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { AccessibilityInfo, Alert, AppState } from "react-native";
import { useAccountPresentation } from "../../../account/preferences/AccountProvider";
import type { CellValue, MessageKey } from "../../../reuse/database";
import { createEditSession } from "./editSession";
import type { CellDraft, CellDraftSlot, DraftInput } from "./drafts";

export class DraftRefusal extends Error {
  constructor(readonly label: MessageKey) {
    super(label);
  }
}

/** The value a merged draft started from, or undefined for a draft saved before drafts kept it (a fingerprint). */
function draftBase(base: string): CellValue | undefined {
  try {
    const value = JSON.parse(base) as unknown;
    return value === null || Array.isArray(value) ? (value as CellValue) : undefined;
  } catch {
    return undefined;
  }
}

export function useCellDraftEditor({
  value,
  initialInput,
  parse,
  commit,
  close: cancel,
  draftSlot,
  retainDraft,
  invalid,
  spokenLabel,
  keepOpenOnBlur = false,
  protectRecoveredInput,
  requiresExplicitSave,
  canReplace = true,
  merge,
}: {
  value: CellValue;
  initialInput: (value: CellValue) => DraftInput;
  parse: (input: DraftInput) => CellValue | undefined;
  commit: (value: CellValue, replace: boolean, input: DraftInput) => Promise<void>;
  close: () => void;
  draftSlot?: CellDraftSlot;
  retainDraft?: () => () => void;
  invalid: MessageKey;
  spokenLabel: string;
  keepOpenOnBlur?: boolean;
  protectRecoveredInput?: (input: DraftInput) => boolean;
  requiresExplicitSave?: (input: DraftInput) => boolean;
  canReplace?: boolean;
  /**
   * Saves the draft as a change against the cell's current value instead of a whole value: given the value the draft
   * started from, the draft and the current value, returns what to write. The draft then keeps its base as JSON, and
   * a cell changed meanwhile is not a conflict.
   */
  merge?: (base: CellValue, draft: CellValue, current: CellValue) => CellValue;
}) {
  const { t } = useAccountPresentation();
  const [slot] = useState(draftSlot);
  const [initial] = useState(value);
  const [defaultInput] = useState(() => initialInput(initial));
  const [recovery] = useState(() => {
    try {
      const entry = slot?.read();
      return { draft: entry && Array.isArray(defaultInput) === Array.isArray(entry.input) ? entry : undefined, failed: false };
    } catch {
      return { failed: true };
    }
  });
  const [error, setError] = useState<MessageKey | undefined>(() => (recovery.failed ? "mobileSidebar.editFailed" : undefined));
  const [session] = useState(() => createEditSession(initial, merge ? JSON.stringify : slot?.fingerprint, recovery.draft?.base));
  const [input, setInput] = useState<DraftInput>(recovery.draft?.input ?? defaultInput);
  const [unparsed] = useState(() => (recovery.draft && protectRecoveredInput?.(recovery.draft.input) ? recovery.draft.input : undefined));
  const inputRef = useRef(input);
  const dirty = useRef(Boolean(recovery.draft));
  const checkpoint = useRef(recovery.draft);
  const savedWhileTyping = useRef<{ before: CellValue; after: CellValue } | undefined>(undefined);
  const pending = useRef<{ input: DraftInput; result: Promise<boolean> } | undefined>(undefined);
  const mounted = useRef(false);
  const latest = useRef<
    { submit: (reason?: "unmount" | "background" | "replace" | "blur") => Promise<boolean>; close: () => void; discard: () => void } | undefined
  >(undefined);
  useEffect(() => {
    AccessibilityInfo.announceForAccessibility(spokenLabel);
  }, [spokenLabel]);

  function showError(key: MessageKey, input: DraftInput) {
    const text = Array.isArray(input) ? input.join(", ") : input;
    Alert.alert(t(key), recovery.draft || checkpoint.current ? t("mobileDatabase.recoveredDraft") : undefined, [
      ...(slot ? [{ text: t("common.copy"), onPress: () => void slot.copy(text).catch(() => undefined) }] : []),
      { text: t("common.close") },
    ]);
  }

  function refuse(key: MessageKey, input: DraftInput, reason?: "unmount" | "background" | "replace" | "blur") {
    if (!mounted.current) showError(key, input);
    else {
      setError(key);
      AccessibilityInfo.announceForAccessibility(t(key));
      if (key === "mobileSidebar.syncConflicted" && reason !== "background" && canReplace) {
        Alert.alert(t(key), undefined, [
          { text: t("common.cancel"), style: "cancel" },
          { text: t("mobileDiscussion.keepServer"), onPress: () => latest.current?.discard() },
          {
            text: t("mobileDatabase.replaceValue"),
            onPress: () =>
              void latest.current?.submit("replace").then((saved) => {
                if (saved && mounted.current) latest.current?.close();
              }),
          },
        ]);
      }
    }
    return false;
  }

  function persist(input: DraftInput) {
    if (!slot || unparsed !== undefined) return;
    const entry: CellDraft = { base: session.base, input };
    try {
      // Checkpoint while the app is active. iOS can terminate before an AppState callback reaches JS.
      slot.write(entry);
      checkpoint.current = entry;
    } catch {
      if (mounted.current) setError("mobileSidebar.editFailed");
      else showError("mobileSidebar.editFailed", input);
    }
  }

  function clearDraft() {
    if (!slot || !checkpoint.current) return;
    try {
      if (JSON.stringify(slot.read()) === JSON.stringify(checkpoint.current)) slot.write(null);
      checkpoint.current = undefined;
    } catch {
      showError("mobileSidebar.editFailed", inputRef.current);
    }
  }

  function change(input: DraftInput) {
    setError(undefined);
    inputRef.current = input;
    dirty.current = true;
    persist(input);
    setInput(input);
  }

  async function save(input: DraftInput, reason?: "unmount" | "background" | "replace" | "blur") {
    if (!dirty.current) return true;
    if (reason && reason !== "replace" && (unparsed !== undefined || requiresExplicitSave?.(input))) return false;
    const candidate = !recovery.draft && input === defaultInput ? initial : parse(input);
    // The journal can finish before the view delivers its optimistic value as a prop.
    const justSaved = savedWhileTyping.current;
    const current = justSaved && JSON.stringify(value) === JSON.stringify(justSaved.before) ? justSaved.after : value;
    // A merged draft already contains the current value, so it is written over it.
    const base = merge && candidate !== undefined ? draftBase(session.base) : undefined;
    const next = base !== undefined ? merge!(base, candidate!, current) : candidate;
    let refusal: MessageKey | undefined;
    const outcome = await session.submit(
      current,
      next,
      async (next) => {
        try {
          await commit(next, reason === "replace", input);
        } catch (error) {
          if (error instanceof DraftRefusal) refusal = error.label;
          throw error;
        }
      },
      reason === "replace" || base !== undefined,
    );
    if (outcome === "saved" || outcome === "unchanged") {
      if (inputRef.current !== input) {
        const nextBase = outcome === "saved" ? next! : current;
        if (outcome === "saved") savedWhileTyping.current = { before: value, after: nextBase };
        session.continueFrom(nextBase);
        persist(inputRef.current);
        return false;
      }
      clearDraft();
      dirty.current = false;
      if (reason === "blur" && keepOpenOnBlur) {
        const nextBase = outcome === "saved" ? next! : current;
        if (outcome === "saved") savedWhileTyping.current = { before: value, after: nextBase };
        session.continueFrom(nextBase);
      }
      if (outcome === "saved") AccessibilityInfo.announceForAccessibility(t("common.saved"));
      return true;
    }
    if (outcome === "invalid") return refuse(invalid, input, reason);
    if (outcome === "conflict") return refuse("mobileSidebar.syncConflicted", input, reason);
    if (outcome === "failed") return refuse(refusal ?? "mobileSidebar.editFailed", input, reason);
    return false;
  }

  function submit(reason?: "unmount" | "background" | "replace" | "blur"): Promise<boolean> {
    const active = pending.current;
    if (active) {
      return active.result.then(() => {
        const leaving = reason === "unmount" || reason === "background";
        if (leaving && dirty.current && active.input !== inputRef.current) return latest.current?.submit(reason) ?? false;
        return false;
      });
    }
    const input = inputRef.current;
    const result = save(input, reason).finally(() => {
      pending.current = undefined;
    });
    pending.current = { input, result };
    return result;
  }

  function cancelEdit() {
    session.cancel();
    dirty.current = false;
    if (unparsed === undefined) clearDraft();
    cancel();
  }

  function dismissEdit() {
    session.cancel();
    dirty.current = false;
    cancel();
  }

  function copyDraft() {
    if (typeof unparsed === "string") void slot?.copy(unparsed).catch(() => undefined);
  }

  useLayoutEffect(() => {
    latest.current = { submit, close: cancel, discard: cancelEdit };
  });
  // A merged draft follows the cell while it is open: a file this iPad's upload or a browser added shows in the editor
  // at once, and the person's own changes stay on top of it. The draft is then based on the cell as it is now.
  useEffect(() => {
    if (!merge || pending.current) return;
    const base = draftBase(session.base);
    if (base === undefined || JSON.stringify(base) === JSON.stringify(value)) return;
    const draft = dirty.current ? parse(inputRef.current) : base;
    if (draft === undefined) return;
    session.continueFrom(value);
    const next = initialInput(merge(base, draft, value));
    inputRef.current = next;
    setInput(next);
    if (dirty.current) persist(next);
  }, [value]);
  useEffect(() => {
    let suspending = false;
    const subscription = AppState.addEventListener("change", async (state) => {
      if ((state !== "inactive" && state !== "background") || suspending || !dirty.current) return;
      suspending = true;
      const save = async () => {
        if ((await latest.current?.submit("background")) && mounted.current) latest.current?.close();
      };
      try {
        if (slot) await slot.background(save);
        else await save();
      } finally {
        suspending = false;
      }
    });
    return () => subscription.remove();
  }, [slot]);
  useLayoutEffect(() => {
    mounted.current = true;
    const releaseView = retainDraft?.();
    const releaseEditor = slot?.retainEditor?.();
    const release = () => {
      releaseEditor?.();
      releaseView?.();
    };
    return () => {
      mounted.current = false;
      // React can immediately remount effects in development. Only a genuine removal closes this draft.
      queueMicrotask(() => {
        if (mounted.current) {
          release();
          return;
        }
        const editor = latest.current;
        if (editor) void editor.submit("unmount").finally(release);
        else release();
        editor?.close();
      });
    };
  }, [retainDraft, slot]);
  function blur() {
    void submit("blur").then((saved) => {
      if (saved && mounted.current && !keepOpenOnBlur) cancel();
    });
  }

  // A merged draft follows the cell unless it was saved by an earlier version, with a fingerprint as its base.
  const followsCell = !!merge && draftBase(session.base) !== undefined;
  return {
    input,
    change,
    error,
    recovered: Boolean(recovery.draft),
    submit,
    cancel: cancelEdit,
    dismissEdit,
    blur,
    showError,
    unparsed,
    copyDraft,
    followsCell,
  };
}
