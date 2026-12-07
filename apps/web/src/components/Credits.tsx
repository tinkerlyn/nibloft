import { t } from "@nibloft/shared";
import { useSourceCodeUrl } from "../lib/health";

/**
 * The upstream credit and licence notices. SOURCE_CODE_URL points to the running version's source (AGPL section 13).
 */
export function Credits({ className = "" }: { className?: string }) {
  const url = useSourceCodeUrl();
  return (
    <span className={`inline-flex flex-wrap items-center gap-x-1.5 ${className}`} data-credits>
      <a href="https://github.com/btronquo/Nootion" target="_blank" rel="noreferrer" className="hover:underline">
        {t("credits.basedOn")}
      </a>
      {url && (
        <>
          <span aria-hidden>·</span>
          <a href={url} target="_blank" rel="noreferrer" className="hover:underline" data-source-code>
            {t("credits.sourceCode")}
          </a>
        </>
      )}
      <span aria-hidden>·</span>
      <a href="/LICENSE.txt" target="_blank" rel="noreferrer" className="hover:underline">
        {t("credits.license")}
      </a>
      <span aria-hidden>·</span>
      <a href="/THIRD-PARTY-NOTICES.txt" target="_blank" rel="noreferrer" className="hover:underline">
        {t("credits.thirdPartyNotices")}
      </a>
    </span>
  );
}
