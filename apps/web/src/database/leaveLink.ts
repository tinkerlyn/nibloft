/** Before a link is removed from the section "Links": the focus goes on to the next one, or to the button when it was the last. */
export function leaveLink(section: HTMLElement | null, link: string, button: HTMLElement | null) {
  const buttons = [...(section?.querySelectorAll<HTMLElement>("[data-unlink]") ?? [])];
  const at = buttons.findIndex((el) => el.dataset.unlink === link);
  (buttons[at + 1] ?? buttons[at - 1] ?? button)?.focus();
}
