import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { FILE_IMPORT_ACCEPT, SURFACE_IMPORT_SUFFIX, t, type FileImportJob } from "@nibloft/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { FileImportSection } from "../src/components/FileImport";
import { fileImportErrorMessage, fileImportSelectionError } from "../src/lib/file-import";

vi.mock("../src/editor/nodes", () => ({ formatSize: (bytes: number) => String(bytes) }));
vi.mock("../src/lib/branding", () => ({ useBranding: () => ({ name: "Nibloft" }) }));

function renderJob(patch: Partial<FileImportJob> = {}) {
  const job: FileImportJob = {
    id: "job",
    workspaceId: "space",
    status: "done",
    phase: "pages",
    done: 1,
    total: 1,
    report: { pages: 0, databases: 0, rows: 1, files: 0, links: 0, notes: {}, details: {} },
    error: null,
    startedAt: 0,
    undone: false,
    sources: [`notebook${SURFACE_IMPORT_SUFFIX}`],
    ...patch,
  };
  const client = new QueryClient();
  client.setQueryData(["workspaces"], [{ id: "space", name: "Personal", role: "owner" }]);
  client.setQueryData(["file-import", "space"], { job });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <FileImportSection />
    </QueryClientProvider>,
  );
}

describe("Notebook and Whiteboard import UI", () => {
  it("advertises only the recognized surface JSON suffix and explains workspace ZIPs", () => {
    const html = renderJob();
    expect(html).toContain(`accept="${FILE_IMPORT_ACCEPT},image/*,application/pdf"`);
    expect(FILE_IMPORT_ACCEPT.split(",")).toContain(SURFACE_IMPORT_SUFFIX);
    expect(FILE_IMPORT_ACCEPT.split(",")).not.toContain(".json");
    expect(html).toContain(t("fileImport.surfaceHelp"));
  });

  it("rejects a plain JSON selection and requires standalone surfaces to be sent individually", () => {
    const surface = new File(["{}"], "notes.NIBLOFT-SURFACE.JSON", { type: "application/json" });
    const text = new File(["notes"], "notes.md");
    const zip = new File(["data"], "workspace.zip");
    expect(fileImportSelectionError([surface])).toBeUndefined();
    expect(fileImportSelectionError([zip])).toBeUndefined();
    expect(fileImportSelectionError([zip, text])).toBeUndefined();
    expect(fileImportSelectionError([surface, text])).toBe("fileImport.error.surfaceBatch");
    expect(fileImportSelectionError([zip, new File(["{}"], "team.json")])).toBe("fileImport.error.json");
  });

  it("shows a successful rows-only job and offers undo", () => {
    const html = renderJob();
    expect(html).toContain(t("fileImport.done"));
    expect(html).toContain(t("fileImport.count.rows", { count: 1 }));
    expect(html).toContain(t("fileImport.undo"));
    expect(html).not.toContain(t("fileImport.nothing"));
    expect(renderJob({ status: "failed", undone: true })).toContain(t("fileImport.undone"));
  });

  it("says that an import that stopped halfway has to be undone before it is tried again", () => {
    const report = { pages: 2, databases: 0, rows: 0, files: 0, links: 0, notes: {}, details: {} };
    const failed = { status: "failed", errorCode: "storage_limit" } as const;
    expect(renderJob({ ...failed, report })).toContain(t("fileImport.partial"));
    expect(renderJob({ ...failed, report, undone: true })).not.toContain(t("fileImport.partial"));
    expect(renderJob({ ...failed, report: { ...report, pages: 0 } })).not.toContain(t("fileImport.partial"));
    expect(renderJob({ report })).not.toContain(t("fileImport.partial"));
  });

  it("shows actionable failures and preserves the message from servers predating surface import", () => {
    expect(renderJob({ status: "failed", errorCode: "unsupported_surface_version" })).toContain(t("fileImport.error.surfaceVersion"));
    expect(renderJob({ status: "failed", errorCode: "unsupported_surface_layout" })).toContain(t("fileImport.error.surfaceLayout"));
    expect(renderJob({ status: "failed", errorCode: "page_type_disabled" })).toContain(t("typedCreate.disabled"));
    const oldError = t("error.surfaceImportUnavailable");
    expect(renderJob({ status: "failed", errorCode: "invalid_input", error: oldError })).toContain(oldError);
    expect(fileImportErrorMessage("storage_limit", "fallback")).toBe(t("policy.storageLimit"));
  });

  it("explains which storage limit stopped an import, or that one did when the server gives no known reason", () => {
    const refused = { status: "failed", errorCode: "storage_limit", error: "Other locale" } as const;
    expect(renderJob({ ...refused, errorReason: "member_allocation" })).toContain(t("policy.storage.memberAllocation"));
    expect(renderJob({ ...refused, errorReason: "pool_limit" })).toContain(t("policy.storage.poolLimit"));
    expect(renderJob(refused)).toContain(t("policy.storageLimit"));
    expect(renderJob({ ...refused, errorReason: "future_limit" as never })).toContain(t("policy.storageLimit"));
    expect(fileImportErrorMessage("storage_limit", "fallback", "instance_limit")).toBe(t("policy.storage.instanceLimit"));
    // A reason belongs to a storage refusal only.
    expect(fileImportErrorMessage("other", "fallback", "pool_limit")).toBe("fallback");
  });
});
