import { expect, test } from "bun:test";
import type { ToolDetails } from "./contract.ts";
import { provenance } from "./provenance.ts";

test("uses task result identity and prefers structured manifests, even for read-only work", () => {
  const report = "<changed-files>\nsrc/tool.ts\n</changed-files>";
  const details = {
    results: [
      { output: report },
      { id: "read-only", output: report, structuredOutput: { data: { changed: [] } } },
      { id: "worker", output: report, structuredOutput: { data: { verdict: "pass" } } },
    ],
  } as unknown as ToolDetails;
  expect(provenance.fromDetails(details)).toEqual([
    { id: "read-only", report, manifest: [] },
    { id: "worker", report, manifest: ["src/tool.ts"] },
  ]);
});

test("takes evidence only from a child's completed assistant text", () => {
  const content = [
    { type: "text", text: "Reviewed" },
    { type: "toolCall", text: "not report text" },
    { type: "text", text: '{"manifest":[]}' },
  ];
  expect(
    provenance.fromEvent({
      id: "worker",
      event: { type: "message_end", message: { role: "user", content } },
    }),
  ).toBeNull();
  expect(
    provenance.fromEvent({
      id: "worker",
      event: { type: "message_update", message: { role: "assistant", content } },
    }),
  ).toBeNull();
  expect(
    provenance.fromEvent({
      id: "worker",
      event: { type: "message_end", message: { role: "assistant", content } },
    }),
  ).toEqual({ id: "worker", report: 'Reviewed\n{"manifest":[]}', manifest: [] });
});

test("keeps distinct children and preserves a known manifest until that child supplies one", () => {
  const added = provenance.merge(
    [
      { id: "worker", report: "Original", manifest: ["src/tool.ts"] },
      { id: "other", report: "Read only", manifest: [] },
    ],
    { id: "new", report: "New report", manifest: ["src/new.ts"] },
  );
  expect(added).toEqual([
    { id: "worker", report: "Original", manifest: ["src/tool.ts"] },
    { id: "other", report: "Read only", manifest: [] },
    { id: "new", report: "New report", manifest: ["src/new.ts"] },
  ]);
  const updated = provenance.merge(added, { id: "worker", report: "Updated", manifest: null });
  expect(updated).toEqual([
    { id: "worker", report: "Updated", manifest: ["src/tool.ts"] },
    { id: "other", report: "Read only", manifest: [] },
    { id: "new", report: "New report", manifest: ["src/new.ts"] },
  ]);
  expect(provenance.merge(updated, { id: "worker", report: "", manifest: [] })).toEqual([
    { id: "worker", report: "Updated", manifest: [] },
    { id: "other", report: "Read only", manifest: [] },
    { id: "new", report: "New report", manifest: ["src/new.ts"] },
  ]);
});

test("distinguishes a missing manifest from an explicitly read-only subagent report", () => {
  function manifestIn(content: string) {
    return provenance.fromEvent({
      id: "worker",
      event: { type: "message_end", message: { role: "assistant", content } },
    })?.manifest;
  }
  expect(manifestIn("The subagent reported no changes.")).toBeNull();
  expect(manifestIn("<changed-files>\n</changed-files>")).toEqual([]);
  expect(manifestIn('{"result":{"changed_files":null}}')).toEqual([]);
  expect(manifestIn('```json\n{"result":{"changedFiles":["src/tool.ts"]}}\n```')).toEqual([
    "src/tool.ts",
  ]);
  expect(manifestIn("<changed-files>\n- `src/tool.ts`\n</changed-files>")).toEqual(["src/tool.ts"]);
});

test("preserves the child system prompt instructions byte for byte", () => {
  expect(provenance.childInstructions).toBe(
    "[GATE CHECKER] the gate checks the paths your report lists against the real diff. end your report with this block, listing exactly the files you changed, one path per line:\n" +
      "<changed-files>\npath/to/file.ts\n</changed-files>\n" +
      "if your output is JSON, put the same list in a changed/changedFiles/changed_files/manifest field instead.\n" +
      "if you changed no files, leave the block or the array empty; that is the valid answer for a read-only task.\n\n" +
      "optional: when the task or environment gets in your way (confusing docs, dead ends, awkward tool output, a tool that fails without an error), report it with `record_frustration`: a tool, or a `bash` command when your tool list lacks it. papercuts count even when nothing failed.\n",
  );
});
