import { createContext, useContext, useEffect } from "react";

type CustomIconImages = {
  /** Cached custom icon images (`file://` URLs) by icon value (`icon:<id>`). */
  images: ReadonlyMap<string, string>;
  /** Asks for the images of these icon values to be fetched, when they are not on this device yet. */
  want: (values: Iterable<string | null | undefined>) => void;
};

const none: CustomIconImages = { images: new Map(), want: () => undefined };
const CustomIconImagesContext = createContext<CustomIconImages>(none);

/** Set by the account's shell. */
export const CustomIconImagesProvider = CustomIconImagesContext.Provider;

/** Cached custom icon images by icon value, as the account's shell provides them. */
export function useCustomIconImages(): ReadonlyMap<string, string> {
  return useContext(CustomIconImagesContext).images;
}

/** Fetches the images of the custom icons among these values once they are on screen, if they are not cached yet. */
export function useWantCustomIcons(values: readonly (string | null | undefined)[]) {
  const { images, want } = useContext(CustomIconImagesContext);
  const missing = values.filter((value) => value?.startsWith("icon:") && !images.has(value)).join("\n");
  useEffect(() => {
    if (missing) want(missing.split("\n"));
  }, [missing, want]);
}

/** The cached image of a page icon, when it is a custom icon on this device; asks for it when it is not yet. */
export function useCustomIconImage(icon: string | null | undefined): string | undefined {
  useWantCustomIcons([icon]);
  const { images } = useContext(CustomIconImagesContext);
  return icon ? images.get(icon) : undefined;
}
