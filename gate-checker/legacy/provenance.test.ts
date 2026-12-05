import { expect, test } from "bun:test";
import { mergeprovenance, provenancefromdetails, provenancefromevent } from "./provenance.js";

test("uses task result identity and prefers structured manifests, even for read-only work", () => {
  const report = "<changed-files>\nsrc/tool.ts\n</changed-files>";
  expect(
    provenancefromdetails({
      results: [
        { output: report },
        { id: "read-only", output: report, structuredOutput: { data: { changed: [] } } },
        { id: "worker", output: report, structuredOutput: { data: { verdict: "pass" } } },
      ],
    }),
  ).toEqual([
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
    provenancefromevent({
      id: "worker",
      event: { type: "message_end", message: { role: "user", content } },
    }),
  ).toBeNull();
  expect(
    provenancefromevent({
      id: "worker",
      event: { type: "message_update", message: { role: "assistant", content } },
    }),
  ).toBeNull();
  expect(
    provenancefromevent({
      id: "worker",
      event: { type: "message_end", message: { role: "assistant", content } },
    }),
  ).toEqual({ id: "worker", report: 'Reviewed\n{"manifest":[]}', manifest: [] });
});

test("keeps distinct children and preserves a known manifest until that child supplies one", () => {
  const added = mergeprovenance(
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
  const updated = mergeprovenance(added, { id: "worker", report: "Updated", manifest: null });
  expect(updated).toEqual([
    { id: "worker", report: "Updated", manifest: ["src/tool.ts"] },
    { id: "other", report: "Read only", manifest: [] },
    { id: "new", report: "New report", manifest: ["src/new.ts"] },
  ]);
  expect(mergeprovenance(updated, { id: "worker", report: "", manifest: [] })).toEqual([
    { id: "worker", report: "Updated", manifest: [] },
    { id: "other", report: "Read only", manifest: [] },
    { id: "new", report: "New report", manifest: ["src/new.ts"] },
  ]);
});
