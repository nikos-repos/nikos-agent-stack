import { expect, test } from "bun:test";
import { join } from "node:path";
import { createEvidence } from "./evidence.ts";
import { calls, findings, fixtureRepo, homePathLine, results, subagents } from "./fixtures.ts";

test("observes asks and resolves write and edit targets against the tool cwd", () => {
  const evidence = createEvidence();
  expect(evidence.observeCall(calls.ask, fixtureRepo)).toEqual({ writes: [] });
  expect(evidence.observeCall({ ...calls.write, input: {} }, fixtureRepo)).toEqual({ writes: [] });
  expect(evidence.snapshot()).toMatchObject({ askedUser: true, wroteFiles: false });
  expect(evidence.observeCall(calls.write, fixtureRepo)).toEqual({
    writes: [join(fixtureRepo, "src/new.ts")],
  });
  const input = { cwd: "pkg", paths: ["src/parser.ts", "/elsewhere/tool.ts"] };
  expect(evidence.observeCall({ ...results.edit, input }, fixtureRepo)).toEqual({
    writes: [join(fixtureRepo, "pkg/src/parser.ts"), "/elsewhere/tool.ts"],
  });
  expect(evidence.snapshot().wroteFiles).toBe(true);
});

test("records read and edit snapshot tags, including on error results", () => {
  const evidence = createEvidence();
  evidence.observeResult(results.read);
  evidence.observeResult({ ...results.edit, text: "[src/parser.ts#b3c4]", isError: true });
  evidence.observeResult({ ...results.write, text: "[src/new.ts#FFFF]" });
  expect(evidence.snapshot()).toMatchObject({
    hadToolError: true,
    snapshotTags: new Set(["1A2B", "B3C4"]),
  });
});

test("returns only successful write and edit additions with new-file line numbers", () => {
  const evidence = createEvidence();
  expect(evidence.observeResult({ ...results.write, isError: true }).added).toBeNull();
  expect(evidence.observeResult({ ...results.edit, isError: true }).added).toBeNull();
  expect(evidence.observeResult(results.write).added).toEqual(
    new Map([
      [
        "src/new.ts",
        [
          { line: 1, text: homePathLine },
          { line: 2, text: "" },
        ],
      ],
    ]),
  );
  const parser = {
    path: "src/parser.ts",
    diff: "  8|same\n- 9|old\n+ 9|new\n+10|extra | kept\n 11|same again\n-21|old\n+22|newer",
  };
  const parserLines = [
    { line: 9, text: "new" },
    { line: 10, text: "extra | kept" },
    { line: 22, text: "newer" },
  ];
  expect(evidence.observeResult({ ...results.edit, details: parser }).added).toEqual(
    new Map([["src/parser.ts", parserLines]]),
  );
  const perFileResults = [parser, { path: "/elsewhere/tool.ts", diff: "+1|first" }];
  const several = { diff: `${parser.diff}\n+1|first`, perFileResults };
  expect(evidence.observeResult({ ...results.edit, details: several }).added).toEqual(
    new Map([
      ["src/parser.ts", parserLines],
      ["/elsewhere/tool.ts", [{ line: 1, text: "first" }]],
    ]),
  );
  expect(evidence.observeResult({ ...results.edit, details: undefined }).added).toBeNull();
});

test("merges successful task results and replaces child reports when given a new list", () => {
  const evidence = createEvidence();
  evidence.setSubagents(subagents);
  evidence.observeResult({ ...results.task, toolName: "bash" });
  evidence.observeResult({ ...results.task, isError: true });
  expect(evidence.snapshot().subagents).toEqual(subagents);
  evidence.observeResult(results.task);
  expect(evidence.snapshot().subagents).toEqual([
    ...subagents,
    {
      id: "DocsFix",
      report: "updated docs.\n<changed-files>\ndocs/parser.md\n</changed-files>",
      manifest: ["docs/parser.md"],
    },
  ]);
  evidence.setSubagents(subagents);
  expect(evidence.snapshot().subagents).toEqual(subagents);
});

test("retains same-batch duplicates and clears request evidence", () => {
  const evidence = createEvidence();
  evidence.markWrote();
  expect(evidence.snapshot().wroteFiles).toBe(true);
  evidence.setVerified(true);
  expect(evidence.snapshot().verifyPassed).toBe(true);
  evidence.setVerified(false);
  expect(evidence.snapshot().verifyPassed).toBe(false);
  evidence.setVerified(true);
  evidence.markJudged(["ParserFix"]);
  evidence.markJudged(["ParserFix", "DocsFix"]);
  expect(evidence.snapshot().judgedChildren).toEqual(new Set(["ParserFix", "DocsFix"]));
  const [finding] = findings;
  const duplicate = { ...finding };
  expect(evidence.unflagged([finding, duplicate])).toEqual([finding, duplicate]);
  expect(evidence.unflagged([finding, duplicate])).toEqual([]);
  evidence.observeCall(calls.ask, fixtureRepo);
  evidence.observeResult(results.failed);
  evidence.observeResult(results.read);
  evidence.setSubagents(subagents);

  evidence.reset();

  expect(evidence.snapshot()).toEqual({
    askedUser: false,
    wroteFiles: false,
    hadToolError: false,
    verifyPassed: false,
    snapshotTags: new Set(),
    subagents: [],
    judgedChildren: new Set(),
  });
  expect(evidence.unflagged([finding])).toEqual([finding]);
});
