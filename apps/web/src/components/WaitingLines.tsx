import { useEffect, useState } from "react";
import { currentLocale, type Locale } from "@nibloft/shared";
import { SkeletonLines } from "./Skeleton";

/** How long the lines stand alone: a page that comes sooner shows no words. */
export const QUIET = 4_000;

const messages = {
  en: "This page is still on its way. The connection to the server may be slow or down.",
  de: "Diese Seite wird noch geladen. Die Verbindung zum Server ist möglicherweise langsam oder unterbrochen.",
  es: "Esta página aún se está cargando. Puede que la conexión con el servidor sea lenta o se haya interrumpido.",
  fr: "Cette page est encore en cours de chargement. La connexion au serveur est peut-être lente ou interrompue.",
  it: "Questa pagina è ancora in fase di caricamento. La connessione al server potrebbe essere lenta o interrotta.",
} satisfies Record<Locale, string>;

type Wait = { id: string; phase: "loading" | "shown" | "none"; at: number };

/**
 * When the page `id` was asked for, given what was known when it was last drawn. Counted anew once it was shown or
 * couldn't be opened: a page that comes back from the trash has not been on its way since it was first opened.
 */
export function waitOf(last: Wait | undefined, id: string, phase: Wait["phase"]): Wait {
  if (last?.id === id && last.phase === phase) return last;
  return { id, phase, at: last?.id === id && last.phase === "loading" ? last.at : performance.now() };
}

/**
 * The lines of a text to come, asked for at `since` (`performance.now()`), with a sentence once it takes long. `quiet`:
 * something else on the page already says why.
 */
export function WaitingLines({ since, quiet = false, className }: { since: number; quiet?: boolean; className?: string }) {
  const [late, setLate] = useState(() => performance.now() - since >= QUIET);
  useEffect(() => {
    const timer = setTimeout(() => setLate(true), Math.max(0, since + QUIET - performance.now()));
    return () => clearTimeout(timer);
  }, [since]);
  return (
    <div className={className}>
      <SkeletonLines count={5} since={since} />
      {/* There before its words, so that screen readers say them when they come. */}
      <p role="status" className="mt-6 text-sm text-neutral-500">
        {late && !quiet && messages[currentLocale()]}
      </p>
    </div>
  );
}
