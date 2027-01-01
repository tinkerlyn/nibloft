import { t } from "@nibloft/shared";
import { MenuButton } from "../components/SidebarLayout";

/**
 * An address under a space that has nothing: of a feature that is off there, forbidden or not made available, of a space
 * that this person isn't in, or of nothing at all. All read the same.
 */
export function UnavailablePage() {
  return (
    <>
      <header className="px-3 py-1.5 md:hidden">
        <MenuButton />
      </header>
      <p className="mx-auto max-w-3xl px-(--nt-gutter) py-(--nt-gutter-y) text-neutral-500" data-unavailable>
        {t("feature.unavailable")}
      </p>
    </>
  );
}
