import { contentCorpus } from "./content.corpus";
import { contractsCorpus } from "./contracts.corpus";
import { databaseCorpus } from "./database.corpus";
import { datesCorpus } from "./dates.corpus";
import { documentCorpus } from "./document.corpus";
import { engineCorpus } from "./engine.corpus";
import { intlCorpus } from "./intl.corpus";
import { yjsCorpus } from "./yjs.corpus";

export const corpora = [
  ...engineCorpus,
  ...contractsCorpus,
  ...intlCorpus,
  ...datesCorpus,
  ...databaseCorpus,
  ...contentCorpus,
  ...yjsCorpus,
  ...documentCorpus,
];

if (new Set(corpora.map(({ name }) => name)).size !== corpora.length) {
  throw new Error("Portable runtime cases must have distinct names.");
}
