import { accentColorInput, signInMessageInput, type Branding } from "@nibloft/shared";

/** Branding leaves all sign-in text, controls and focus indicators on the user's existing theme. */
export function SignInBranding({ accentColor, signInMessage }: Pick<Branding, "accentColor" | "signInMessage">) {
  const accent = accentColorInput.safeParse(accentColor).data;
  const message = signInMessageInput.safeParse(signInMessage).data;
  if (!accent && !message) return null;
  const origin = typeof window === "undefined" ? undefined : window.location?.origin;
  return (
    <div className="mt-2 space-y-2" data-sign-in-branding>
      {accent && (
        <div
          aria-hidden="true"
          className="mx-auto h-1.5 w-12 rounded-full border border-neutral-500 forced-colors:hidden"
          style={{ backgroundColor: accent }}
          data-sign-in-accent
        />
      )}
      {origin && (
        <p className="text-xs text-neutral-700 wrap-anywhere dark:text-neutral-300" data-sign-in-origin>
          <bdi dir="ltr">{origin}</bdi>
        </p>
      )}
      {message && (
        <p dir="auto" className="text-sm text-neutral-700 wrap-anywhere dark:text-neutral-300" data-sign-in-message>
          {message}
        </p>
      )}
    </div>
  );
}
