import { pluginDocumentCorpus } from "../plugins/document.corpus";
import { contentCorpus } from "./content.corpus";
import { contractsCorpus } from "./contracts.corpus";
import { databaseEvaluationCorpus } from "./database-evaluation.corpus";
import { databaseCorpus } from "./database.corpus";
import { datesCorpus } from "./dates.corpus";
import { documentCorpus } from "./document.corpus";
import { documentEditorBenchmarkCases } from "./documentEditorBenchmark.corpus";
import { documentProjectionBenchmarkCases } from "./documentProjectionBenchmark.corpus";
import { engineCorpus } from "./engine.corpus";
import { intlCorpus } from "./intl.corpus";
import { yjsCorpus } from "./yjs.corpus";

export const corpora = [
  ...engineCorpus,
  ...contractsCorpus,
  ...intlCorpus,
  ...datesCorpus,
  ...databaseCorpus,
  ...databaseEvaluationCorpus,
  ...contentCorpus,
  ...yjsCorpus,
  ...documentCorpus,
  ...pluginDocumentCorpus,
  ...documentProjectionBenchmarkCases,
  ...documentEditorBenchmarkCases,
];

if (new Set(corpora.map(({ name }) => name)).size !== corpora.length) {
  throw new Error("Portable runtime cases must have distinct names.");
}
