import type { ColumnMeaning, LinkRole, StatusCategory } from "@nibloft/shared/property-meanings";
import type { AdoptPart } from "@nibloft/shared/tracker-adopt";
import { NEW_TRACKER_TEXT, type NewTrackerText } from "./new-tracker-text.js";

/**
 * What databases, columns and options are called in the five languages of the app, to suggest what each is for when a tracker is
 * made of databases that are there (adopt-comparison.ts). A suggestion only: the person sees it first and can correct it.
 */

/** Without accents and case. */
export const plain = (name: string) => name.normalize("NFD").replace(/\p{M}/gu, "").trim().replace(/\s+/g, " ").toLowerCase();

/** Whether it is called exactly as in a new tracker, in any language. */
const isCalled = (name: string, key: keyof NewTrackerText) => Object.values(NEW_TRACKER_TEXT).some((text) => plain(text[key]) === plain(name));

/** As in a new tracker, and words that say the same. */
interface Names {
  key?: keyof NewTrackerText;
  words: RegExp;
}

const DATABASES: Record<AdoptPart, Names> = {
  items: {
    key: "items",
    words:
      /\b(work items?|items?|tasks?|issues?|tickets?|packages?|backlog|stor(y|ies)|to-?dos?|aufgaben?|arbeitspakete?|pakete?|vorgange?|taches?|elements? de travail|lots?|tareas?|incidencias?|paquetes?|attivita|compiti|elementi di lavoro|pacchetti)\b/,
  },
  projects: { key: "projects", words: /\b(projects?|products?|projekte?|produkte?|projets?|produits?|proyectos?|productos?|progetti|progetto|prodotti)\b/ },
  sprints: { key: "sprints", words: /\b(sprints?|iterations?|cycles?|iterationen|zyklen|iteraciones|ciclos|iterazioni|cicli)\b/ },
  releases: { key: "releases", words: /\b(releases?|versions?|milestones?|versionen|meilensteine?|jalons?|versiones|hitos?|versioni|rilasci|rilascio)\b/ },
};

const COLUMNS: Partial<Record<ColumnMeaning, Names>> = {
  "task.status": { key: "status", words: /\b(status|statut|estado|stato|state|etat|zustand|progress|fortschritt)\b/ },
  "task.assignee": {
    key: "assignee",
    words:
      /(\b(assignee|assigned to|responsible|in charge|owner|zustandig\w*|verantwortlich\w*|bearbeiter\w*|zugewiesen( an)?|responsable|attribue a|en charge|asignad\w*( a)?|encargad\w*|assegnat\w*( a)?|responsabile|incaricat\w*)\b|^(person|who|wer|qui|quien|chi)$)/,
  },
  "task.due": {
    key: "due",
    words: /(\b(due|deadline|fallig\w*|frist|abgabe\w*|echeance|date limite|vencimiento|vence|fecha limite|scadenza)\b|^(date|datum|fecha|data)$)/,
  },
  "tracker.type": { key: "type", words: /\b(type|kind|category|typ|art|kategorie|genre|categorie|tipo|clase|categoria)\b/ },
  "tracker.priority": {
    key: "priority",
    words: /\b(priority|prio|urgency|importance|prioritat|dringlichkeit|priorite|urgence|prioridad|urgencia|priorita|urgenza)\b/,
  },
  "tracker.project": {
    key: "project",
    words: /\b(projects?|products?|projekte?|produkte?|projets?|produits?|proyectos?|productos?|progett[oi]|prodott[oi])\b/,
  },
  "tracker.sprint": { key: "sprint", words: /\b(sprints?|iterations?|cycles?|zyklus|iteracion|ciclo|iterazione)\b/ },
  "tracker.release": { key: "release", words: /\b(releases?|versions?|milestones?|meilensteine?|jalons?|hitos?|versione|rilascio)\b/ },
  "tracker.estimate": {
    words:
      /\b(estimates?|points|story points|hours|effort|size|schatzung|punkte|stunden|aufwand|grosse|estimation|heures|effort|taille|estimacion|puntos|horas|esfuerzo|tamano|stima|punti|ore|dimensione)\b/,
  },
  "tracker.labels": { key: "labels", words: /\b(labels?|tags?|schlagworter|stichworter|etiketten|etiquettes?|mots-cles|etiquetas?|etichett[ae])\b/ },
  "tracker.reporter": {
    key: "reporter",
    words:
      /\b(report(er|ed by)|created by|author|requested by|erstellt von|gemeldet von|autor|cree par|signale par|auteur|creado por|informado por|creato da|segnalato da|autore)\b/,
  },
  "tracker.reviewer": {
    key: "reviewer",
    words: /\b(review(er|ed by)?|approver|prufer(in)?|gepruft von|relecture|relecteur|relectrice|revisor(a|e)?|revisado por|revisione)\b/,
  },
  "tracker.agent": { key: "agent", words: /\b(ai agent|agents?|ki-agent(en)?|agente?s?|agenti|bot)\b/ },
  "tracker.accepted": {
    key: "accepted",
    words: /\b(accepted|approved|angenommen|abgenommen|freigegeben|accepte|approuve|aceptad[oa]|aprobad[oa]|accettat[oa]|approvat[oa])\b/,
  },
  "number.key": {
    key: "key",
    words: /\b(key|prefix|code|abbreviation|schlussel|kurzel|kurzzeichen|cle|prefixe|clave|prefijo|codigo|chiave|prefisso|codice|sigla)\b/,
  },
  "tracker.project_status": { key: "status", words: /\b(status|statut|estado|stato|state|phase|etat|zustand)\b/ },
  "tracker.lead": {
    key: "lead",
    words:
      /\b(lead|leader|owner|manager|responsible|leitung|leiter(in)?|verantwortlich\w*|responsable|chef|cheffe|pilote|encargad\w*|lider|responsabile|referente)\b/,
  },
  "tracker.sprint_dates": { key: "dates", words: /\b(dates?|period|when|zeitraum|daten|datum|periode|quand|fechas?|periodo|cuando|dat[ae]|quando)\b/ },
  "tracker.target_date": {
    key: "date",
    words: /\b(target|due|date|release(d)?|datum|ziel\w*|termin|cible|echeance|fecha|objetivo|data|scadenza)\b/,
  },
  "tracker.owner": { key: "owner", words: /\b(owner|responsible|lead|verantwortlich\w*|responsable|encargad\w*|responsabile)\b/ },
};

/** Columns whose numbers people may want to keep. */
const NUMBERS =
  /^(#|n[ro°º]\.?|no\.?|num\w*|id|key|code|number|ref\w*|ticket|issue|nummer|schlussel|kennung|cle|code|reference|clave|codigo|chiave|codice|riferimento)\b|\b(id|nr|number|nummer|key|ref)\.?$/;
export const isCalledLikeNumbers = (name: string) => NUMBERS.test(plain(name));

/**
 * The one that is meant by its name. Those called as in a new tracker come before those that only have the word in their name.
 * Several of one rank: nobody can tell, and `several` says so.
 */
function byName<T>(found: readonly T[], nameOf: (one: T) => string, { key, words }: Names): { one?: T; several?: true } {
  const ranks = [(name: string) => !!key && isCalled(name, key), (name: string) => words.test(plain(name))];
  for (const fits of ranks) {
    const [one, ...more] = found.filter((each) => fits(nameOf(each)));
    if (one) return more.length ? { several: true } : { one };
  }
  return {};
}
export const databaseFor = <T extends { title: string }>(found: readonly T[], part: AdoptPart) => byName(found, ({ title }) => title, DATABASES[part]);
export const columnFor = <T extends { name: string }>(found: readonly T[], meaning: ColumnMeaning) => byName(found, ({ name }) => name, COLUMNS[meaning]!);

/** In the order they are asked: "Not started" has to come before "started", and "Ready for review" before "ready". */
const CATEGORIES: [StatusCategory, RegExp][] = [
  [
    "cancelled",
    /\b(cancell?ed|won'?t( do| fix)?|rejected|dropped|duplicate|abandoned|obsolete|declined|abgebrochen|verworfen|abgelehnt|storniert|annule\w*|abandonne\w*|rejete\w*|refuse\w*|cancelad\w*|descartad\w*|rechazad\w*|annullat\w*|scartat\w*|rifiutat\w*|abbandonat\w*)\b/,
  ],
  [
    "backlog",
    /\b(backlog|ideas?|icebox|later|someday|inbox|triage|wish ?list|parked|ideen?|spater|irgendwann|eingang|geparkt|idees?|plus tard|un jour|mas tarde|algun dia|bandeja|idee|piu tardi|un giorno)\b/,
  ],
  ["todo", /\b(not started|nicht begonnen|nicht gestartet|pas commence\w*|non commence\w*|sin empezar|no iniciad\w*|non iniziat\w*)\b/],
  [
    "in_progress",
    /\b(in progress|progress|doing|review\w*|testing|tests?|qa|started|active|wip|working|blocked|waiting|on hold|paused|in arbeit|in bearbeitung|begonnen|gestartet|lauft|laufend|prufung|blockiert|wartet|wartend|pausiert|en cours|relecture|en revue|bloque\w*|en attente|en pause|en curso|en progreso|en marcha|revision|bloquead\w*|en espera|esperando|in corso|in lavorazione|revisione|bloccat\w*|in attesa|sospes\w*)\b/,
  ],
  [
    "done",
    /\b(done|completed?|finished|closed|released|shipped|merged|resolved|fixed|live|erledigt|fertig|abgeschlossen|geschlossen|veroffentlicht|behoben|termine\w*|fini\w*|fait\w*|ferme\w*|livre\w*|publie\w*|resolu\w*|hech\w*|terminad\w*|completad\w*|cerrad\w*|publicad\w*|resuelt\w*|fatt\w*|completat\w*|finit\w*|chius\w*|pubblicat\w*|risolt\w*)\b/,
  ],
  [
    "todo",
    /\b(to-? ?do|open|ready|planned|next|new|queued|offen|geplant|bereit|neu|als nachstes|a faire|prevu\w*|ouvert\w*|pret\w*|nouveau|por hacer|pendiente\w*|planificad\w*|abiert\w*|list[oa]|nuev[oa]|da fare|apert\w*|pianificat\w*|pront[oa]|nuov[oa])\b/,
  ],
];
/** The category that the name of an option says, if it says one. */
export const categoryFor = (name: string): StatusCategory | undefined => CATEGORIES.find(([, words]) => words.test(plain(name)))?.[0];

const ROLES: [LinkRole, RegExp][] = [
  [
    "blockedBy",
    /\b(blocked by|depends on|waits for|waiting (on|for)|requires|needs|after|dependenc(y|ies)|blockiert von|blockiert durch|hangt ab von|wartet auf|abhangig\w*|braucht|nach|bloque par|depend de|attend|apres|bloquead[oa] por|depende de|espera a|bloccat[oa] da|dipende da|attende)\b/,
  ],
  ["blocks", /\b(block(s|ing)|blockiert|bloque|bloquea|blocca)\b/],
  [
    "parent",
    /\b(parents?( item| task)?|epic|belongs to|part of|ubergeordnet\w*|gehort zu|teil von|parente?|fait partie de|principal|parte de|padre|superiore|parte di)\b/,
  ],
  [
    "children",
    /\b(sub-?( ?items?| ?tasks?| ?pages?)|subtasks?|children|unteraufgaben?|unterelemente?|sous-?(taches?|elements?)|enfants?|subtareas?|subelementos?|hij[oa]s|sottoattivita|sottoelementi|figli)\b/,
  ],
  ["duplicatedBy", /\b(duplicated by|dupliziert von|duplique par|duplicad[oa] por|duplicat[oa] da)\b/],
  ["duplicates", /\b(duplicates?( of)?|duplikat( von)?|doublon( de)?|duplicad[oa]( de)?|duplicat[oa]( di)?)\b/],
  [
    "related",
    /\b(related( to)?|see also|relates to|verwandt\w*|siehe auch|zusammenhang|bezug|lie\w* a|voir aussi|relacionad\w*|ver tambien|correlat\w*|collegat\w*|vedi anche)\b/,
  ],
];
/** What a column of links between items says by its name, if it says anything. */
export const roleFor = (name: string): LinkRole | undefined => ROLES.find(([, words]) => words.test(plain(name)))?.[0];

/** The option that is called like one of a new tracker, such as "Bug". */
const SAME: Partial<Record<keyof NewTrackerText, RegExp>> = {
  bug: /^(bugs?|defects?|errors?|fehler|erreurs?|anomalies?|errores|difetti|difetto)$/,
  feature: /^(features?|stor(y|ies)|user stor(y|ies)|funktion(en)?|fonctionnalites?|funcionalidad(es)?|funzionalita)$/,
  epic: /^(epics?|epen|epiques?|epicas?|epiche)$/,
  task: /^(tasks?|to-?dos?|chores?|aufgaben?|taches?|tareas?|attivita|compiti|compito)$/,
};
export const optionFor = <T extends { name: string }>(options: readonly T[], key: keyof NewTrackerText): T | undefined =>
  options.find(({ name }) => isCalled(name, key)) ?? options.find(({ name }) => SAME[key]?.test(plain(name)));
