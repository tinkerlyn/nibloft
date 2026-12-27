import type { ComponentProps } from "react";

/** The frame of a typed body on a public page: the same while its code loads (pages/PublicPage.tsx). */
export function PublicFrame({ className = "", ...props }: ComponentProps<"div">) {
  return (
    <div
      {...props}
      className={`${className} flex h-[min(80dvh,64rem)] flex-col overflow-hidden rounded-lg border border-neutral-200 dark:border-neutral-800`}
    />
  );
}
