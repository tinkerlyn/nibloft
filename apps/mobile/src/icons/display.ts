/** A page icon that can be printed as text: an emoji, never a custom icon's reference (`icon:<id>`) or an address. */
export function emojiIcon(icon: string | null | undefined): string | undefined {
  return icon && !/^(custom|icon):/.test(icon) && !icon.startsWith("/") && !icon.includes("://") ? icon : undefined;
}
