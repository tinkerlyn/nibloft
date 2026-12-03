import { t } from "@nibloft/shared";
import { useSourceCodeUrl } from "../lib/health";

/**
 * "Based on Nootion by Boris Tronquoy · Source code": the credit to the project Nibloft was forked from, and the link
 * to the running version's source that the AGPL asks for (section 13). The link comes from SOURCE_CODE_URL.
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
    </span>
  );
}
