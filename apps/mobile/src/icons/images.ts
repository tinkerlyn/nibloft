import { createContext, useContext } from "react";

const noImages: ReadonlyMap<string, string> = new Map();
const CustomIconImages = createContext<ReadonlyMap<string, string>>(noImages);

/** Set by the account's shell: cached custom icon images (`file://` URLs) by icon value (`icon:<id>`). */
export const CustomIconImagesProvider = CustomIconImages.Provider;

/** Cached custom icon images by icon value, as the account's shell provides them. */
export function useCustomIconImages(): ReadonlyMap<string, string> {
  return useContext(CustomIconImages);
}

/** The cached image of a page icon, when it is a custom icon on this device. */
export function useCustomIconImage(icon: string | null | undefined): string | undefined {
  const images = useContext(CustomIconImages);
  return icon ? images.get(icon) : undefined;
}
