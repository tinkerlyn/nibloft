/**
 * The browser's own undo changes a text wherever the focus is, by key, menu or shake. While the text of `page` is hidden (on another
 * tab) nobody would see it: the text stays as it is. Its editor's undo is another one, and works again once the text is shown.
 *
 * Safari and Chrome ask first (`beforeinput`). Firefox asks at the place of the selection, so nobody when there is none in the text:
 * only its `input` tells, when it is done. It is taken back then, at the window, before the editor has read what changed.
 */
export function keepHiddenText(page: HTMLElement): () => void {
  let takingBack = false;
  const isHidden = ({ inputType, target }: InputEvent) => !!inputType?.startsWith("history") && !!(target as Element).closest?.("[data-text-place][hidden]");
  const refuse = (event: InputEvent) => {
    if (!takingBack && isHidden(event)) event.preventDefault();
  };
  const takeBack = (event: Event) => {
    if (takingBack || !page.contains(event.target as Node) || !isHidden(event as InputEvent)) return;
    takingBack = true;
    try {
      document.execCommand((event as InputEvent).inputType === "historyUndo" ? "redo" : "undo");
    } finally {
      takingBack = false;
    }
    // It put the selection in the text, where copying would find it.
    getSelection()?.removeAllRanges();
  };
  page.addEventListener("beforeinput", refuse, true);
  window.addEventListener("input", takeBack, true);
  return () => {
    page.removeEventListener("beforeinput", refuse, true);
    window.removeEventListener("input", takeBack, true);
  };
}
