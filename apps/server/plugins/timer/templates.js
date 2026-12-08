import { randomUUID } from "node:crypto";

export async function makeTemplate(api, text, kind, workspaceId) {
  const { page } = await api("POST", "/pages", { workspaceId, title: text("tracking"), icon: "⏱️" });
  try {
    const study = kind === "study";
    const db = async (label) => (await api("POST", "/databases", { workspaceId, parentId: page.id, title: text(label) })).database;
    const column = async (database, label, type, config = {}) =>
      (await api("POST", `/databases/${database.id}/properties`, { name: text(label), type, config })).property.id;
    const plain = async (database, title) => {
      for (const property of database.properties) {
        const path = `/databases/${database.id}/properties/${property.id}`;
        if (property.type === "title") await api("PATCH", path, { name: text(title) });
        else if (property.type === "multi_select") await api("DELETE", path);
      }
    };
    const options = (keys, colors) => keys.map((id, i) => ({ id, name: text(id), color: colors[i] }));

    const target = await db(study ? "subjects" : "clients");
    await plain(target, "name");
    let projects;
    if (!study) {
      projects = await db("projects");
      await plain(projects, "name");
      await column(projects, "client", "relation", { databaseId: target.id });
    }
    const label = study ? "sessions" : "entries";
    const records = await db(label);
    await plain(records, study ? "comment" : "description");
    const whenProperty = await column(records, "when", "date", { includeTime: true });
    const durationProperty = await column(records, study ? "minutes" : "hours", "number", { decimals: study ? 0 : 2 });
    const relation = await column(records, study ? "subject" : "client", "relation", { databaseId: target.id });
    const category = study
      ? await column(records, "kind", "select", {
          options: options(["reading", "exercises", "revision", "lecture", "writing"], ["blue", "orange", "green", "purple", "pink"]),
        })
      : await column(records, "project", "relation", { databaseId: projects.id });
    const modeProperty = study
      ? await column(records, "mode", "select", { options: options(["pomodoro", "countdown", "stopwatch"], ["red", "blue", "green"]) })
      : null;
    const billable = study ? null : await column(records, "billable", "checkbox");
    const { view } = await api("POST", `/databases/${records.id}/views`, { name: text(study ? "bySubject" : "byProject"), type: "table" });
    await api("PATCH", `/databases/${records.id}/views/${view.id}`, {
      config: { groupBy: study ? relation : category, calculations: { [durationProperty]: "sum" } },
    });

    return {
      pageId: page.id,
      tracker: {
        id: randomUUID(),
        name: text(label),
        icon: study ? "📚" : "💼",
        databaseId: records.id,
        whenProperty,
        durationProperty,
        durationUnit: study ? "minutes" : "hours",
        commentProperty: "title",
        modeProperty,
        pickers: [relation, category, billable].filter(Boolean).map((propertyId) => ({ propertyId, required: false })),
        presets: billable ? { [billable]: "yes" } : {},
        pomodoroLog: "session",
        defaultMode: study ? "pomodoro" : "stopwatch",
        minMinutes: 1,
        maxHours: 8,
      },
    };
  } catch (error) {
    await api("DELETE", `/pages/${page.id}`).catch(() => {});
    throw error;
  }
}
