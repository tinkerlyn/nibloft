import assert from "node:assert/strict";
import { test } from "node:test";
import type { DatabaseProperty } from "../src/databases.js";
import { tIn } from "../src/i18n/index.js";
import { withStoredMeaning, type ColumnMeaning } from "../src/property-meanings.js";
import { declaredTaskColumns, setTaskColumnsInput, suggestTaskColumns, taskColumns, usesOfColumn } from "../src/task-columns.js";

const column = (name: string, type: string, ...meaning: ColumnMeaning[]) =>
  ({ id: name, name, type, config: meaning.length ? { meaning } : {}, position: 0 }) as DatabaseProperty;
const ids = (found: Partial<Record<string, DatabaseProperty>> | undefined) =>
  found && Object.fromEntries(Object.entries(found).flatMap(([part, p]) => (p ? [[part, p.id]] : [])));

test("a task list has a status; who is responsible and when it is due may be missing", () => {
  const [stage, who, when] = [column("Stage", "status", "task.status"), column("Who", "person", "task.assignee"), column("When", "date", "task.due")];
  const of = (...properties: DatabaseProperty[]) => ids(taskColumns({ properties }));
  assert.deepEqual(of(when, column("Title", "title"), who, stage), { status: "Stage", assignee: "Who", due: "When" });
  assert.deepEqual(of(stage), { status: "Stage" });
  assert.deepEqual(of(stage, when), { status: "Stage", due: "When" });
  assert.equal(of(who, when), undefined);
  assert.equal(of(), undefined);
  assert.deepEqual(ids(declaredTaskColumns({ properties: [who, when] })), { assignee: "Who", due: "When" });
});

test("a part that doesn't fit counts as missing", () => {
  const stage = column("Stage", "status", "task.status");
  assert.deepEqual(ids(taskColumns({ properties: [stage, column("Who", "text", "task.assignee")] })), { status: "Stage" });
  assert.equal(taskColumns({ properties: [column("Stage", "select", "task.status")] }), undefined);
  // Two of them: nothing says which one is meant.
  assert.equal(taskColumns({ properties: [stage, column("Other", "status", "task.status")] }), undefined);
});

test("columns are suggested by type and name, in every language", () => {
  const suggested = (...columns: [name: string, type: string][]) => ids(suggestTaskColumns(columns.map(([name, type]) => column(name, type))));
  assert.deepEqual(
    suggested(["Review", "status"], ["Status", "status"], ["Reviewer", "person"], ["Assignee", "person"], ["Created", "date"], ["Due date", "date"]),
    {
      status: "Status",
      assignee: "Assignee",
      due: "Due date",
    },
  );
  for (const [status, assignee, due] of [
    ["Statut", "Responsable", "Échéance"],
    ["Status", "Zuständig", "Fällig am"],
    ["Estado", "Asignado a", "Fecha límite"],
    ["Stato", "Assegnatario", "Scadenza"],
    ["STATE", "Person", "Date"],
  ] as const)
    assert.deepEqual(suggested(["Other", "status"], [status, "status"], [assignee, "person"], [due, "date"]), { status, assignee, due });
  // Any status column is one; a person or a date that is something else isn't suggested, nor a column of another type.
  assert.deepEqual(suggested(["Phase", "status"], ["Contact", "person"], ["Bought on", "date"], ["Residue", "date"]), { status: "Phase" });
  assert.deepEqual(suggested(["Status", "select"], ["Assignee", "text"], ["Deadline", "text"]), {});
});

test("a name that clearly says it is recognised, and one that says something else isn't", () => {
  const suggests = (part: "assignee" | "due", name: string) => !!suggestTaskColumns([column(name, part === "due" ? "date" : "person")])[part];
  const wrong = (part: "assignee" | "due", expected: boolean, names: string[]) =>
    assert.deepEqual(
      names.filter((name) => suggests(part, name) !== expected),
      [],
    );
  wrong("assignee", true, [
    ...["Assignee", "Assigned to", "Assigned", "Owner", "Responsible", "Person responsible", "Person in charge", "Person", " who "],
    ...["Zugewiesen an", "Zugewiesen", "Zugeteilt", "Zuständig", "Verantwortlich", "Verantwortliche Person", "Bearbeiterin"],
    ...["Attribué à", "Assigné à", "Assignée", "Responsable", "En charge", "Personne"],
    ...["Asignado a", "Asignada a", "Encargado", "Persona", "Quién"],
    ...["Assegnato a", "Assegnatario", "Responsabile", "Incaricata", "Chi"],
  ]);
  wrong("assignee", false, [
    ...["Contact person", "Contact", "Person who reported", "Reporter", "Reviewer", "Assigned by", "Home owner", "Customer"],
    ...["Zugewiesen von", "Kontaktperson", "Ansprechpartner", "Gemeldet von", "Attribué par", "Assigné par", "Personne à contacter"],
    ...["Asignado por", "Persona de contacto", "Assegnato da", "Persona di contatto"],
  ]);
  wrong("due", true, [
    ...["Due", "Due date", "Deadline", "Date due", "Date", "Fällig", "Fällig am", "Fälligkeit", "Frist", "Abgabe", "Datum"],
    ...["Échéance", "Date d'échéance", "Date limite", "Vence", "Vencimiento", "Fecha límite", "Fecha", "Scadenza", "Data di scadenza", "Data"],
  ]);
  wrong("due", false, [
    ...["Start date", "End date", "Date of birth", "Purchase date", "Date added", "Created", "Overdue since", "Bought on"],
    ...[
      "Geburtsdatum",
      "Startdatum",
      "Datum des Kaufs",
      "Date de naissance",
      "Date de début",
      "Fecha de inicio",
      "Fecha de nacimiento",
      "Data di nascita",
      "Data di inizio",
    ],
  ]);
});

test("all three are sent, and without a status there is nothing to declare", () => {
  const fits = (value: unknown) => setTaskColumnsInput.safeParse(value).success;
  assert(fits({ status: "a", assignee: "b", due: null }));
  assert(fits({ status: null, assignee: null, due: null }));
  for (const value of [
    {},
    { status: "a" },
    { status: null, assignee: "b", due: null },
    { status: "", assignee: null, due: null },
    { status: "a", assignee: null, due: null, done: "x" },
  ])
    assert(!fits(value), JSON.stringify(value));
});

test("an ordinary change keeps each of the three, and a new type ends it", () => {
  for (const meaning of ["task.status", "task.assignee", "task.due"] as const) {
    assert.deepEqual(withStoredMeaning({ includeTime: true, meaning: ["tracker.owner"] }, { meaning: [meaning] }), { includeTime: true, meaning: [meaning] });
    assert.deepEqual(withStoredMeaning({ meaning: [meaning] }), {});
  }
});

test("what ends with a column names the task list", () => {
  const said = (...meaning: ColumnMeaning[]) => usesOfColumn(column("a", "person", ...meaning), (key, params) => tIn("en", key, params));
  assert.deepEqual(said(), []);
  for (const part of ["status", "assignee", "due"] as const) {
    assert.deepEqual(said(`task.${part}`), [tIn("en", `taskList.ends.${part}`)]);
    assert.match(said(`task.${part}`)[0]!, /task list/);
  }
  assert.deepEqual(said("task.assignee", "tracker.owner"), [
    tIn("en", "taskList.ends.assignee"),
    tIn("en", "property.usedBy", { features: tIn("en", "property.usedBy.tracker") }),
  ]);
});
