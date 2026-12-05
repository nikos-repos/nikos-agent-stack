import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { workspace } from "../test-workspace.ts";
import type { OrchestrationMode } from "./contract.ts";
import { factoryCommand } from "./factory.ts";
import { effects, runs } from "./fixtures.ts";
import { modes } from "./modes.ts";
import { statusLine } from "./status.ts";

test("modes return the four immutable execution policies", () => {
  const expected = {
    babysit: { execute: true, optionalbreakpoints: true, persistent: false },
    plan: { execute: false, optionalbreakpoints: false, persistent: false },
    yolo: { execute: true, optionalbreakpoints: false, persistent: false },
    forever: { execute: true, optionalbreakpoints: false, persistent: true },
  } satisfies Record<OrchestrationMode, unknown>;
  for (const mode of Object.keys(expected) as OrchestrationMode[]) {
    const policy = modes.policy(mode);
    expect(policy).toEqual(expected[mode]);
    expect(Object.isFrozen(policy)).toBe(true);
  }
});

test("modes reject an unsupported name even when it is inherited by the policy table", () => {
  expect(() => modes.policy("toString" as OrchestrationMode)).toThrow(
    new TypeError("unsupported orchestration mode toString"),
  );
});

test("status labels use the project folder name or fall back to the process ID", () => {
  const run = { ...runs.running, input: { projectRoot: join(workspace, "widget") } };
  expect(statusLine.runLabel(run)).toBe("widget");
  expect(statusLine.runLabel(runs.running)).toBe("delivery.review");
  expect(statusLine.runLabel({ ...run, input: { projectRoot: "" } })).toBe("delivery.review");
});

test("status sentences use the first requested phase and the run state's wording", () => {
  expect(
    statusLine.runSentence(runs.waiting_effect, [
      { ...effects.dispatching, key: "phase/plan/check", status: "resolved_ok" },
      effects.requested,
      effects.dispatching,
      { ...effects.dispatched, key: "phase/release/publish" },
    ]),
  ).toBe("delivery.review · build · working");
  expect(statusLine.runSentence(runs.created)).toBe("delivery.review · working");
  expect(statusLine.runSentence(runs.running)).toBe("delivery.review · working");
  expect(statusLine.runSentence(runs.waiting_for_user, [effects.breakpoint])).toBe(
    "delivery.review · your turn",
  );
  expect(statusLine.runSentence(runs.blocked)).toBe("pack.main · blocked");
  expect(statusLine.runSentence(runs.completed)).toBe("delivery.review · done");
  expect(statusLine.runSentence(runs.failed)).toBe("delivery.review · failed");
  expect(statusLine.runSentence(runs.halted)).toBe("delivery.review · paused");
});

test("factory identifies its process and strips only standalone flags", () => {
  expect(factoryCommand.processId).toBe("factory.new-project");
  expect(factoryCommand.flags(" \n--preview\r\nmy plan.md --fresh\n--idea ")).toEqual({
    preview: true,
    fresh: true,
    idea: true,
    target: "my plan.md",
  });
  expect(factoryCommand.flags("--preview --freshly --ideas")).toEqual({
    preview: true,
    fresh: false,
    idea: false,
    target: "--freshly --ideas",
  });
  expect(factoryCommand.flags("plans/--preview --fresh --ideas")).toEqual({
    preview: false,
    fresh: true,
    idea: false,
    target: "plans/--preview  --ideas",
  });
  expect(factoryCommand.flags("plans/--preview --freshly --idea")).toEqual({
    preview: false,
    fresh: false,
    idea: true,
    target: "plans/--preview --freshly",
  });
});

test("factory uses a trimmed idea verbatim and rejects an empty target", () => {
  expect(factoryCommand.request(workspace, "  ~/a new idea  ", true)).toEqual({
    projectroot: workspace,
    entry: { kind: "rough-idea", value: "~/a new idea" },
  });
  expect(() => factoryCommand.request(workspace, " \n\t ", true)).toThrow(
    new Error(
      "/factory needs a target. use /factory <plan-file>, /factory <project-folder> to resume it, or /factory --idea <your idea>.",
    ),
  );
});

test("factory expands a tilde path but preserves a literal tilde in a plan filename", () => {
  const plan = join(workspace, "plan.md");
  const literal = join(workspace, "~plan.md");
  writeFileSync(plan, "plan");
  writeFileSync(literal, "other plan");
  const fromHome = relative(homedir(), plan);
  // Only the expansion's final path is inspected; even an unexpanded target stays in the workspace.
  const cwd = join(workspace, ...fromHome.split("/").map(() => "nested"));
  expect(factoryCommand.request(cwd, `~/${fromHome}`, false)).toEqual({
    projectroot: workspace,
    entry: { kind: "spec", value: plan },
  });
  expect(factoryCommand.request(workspace, "~plan.md", false)).toEqual({
    projectroot: workspace,
    entry: { kind: "spec", value: literal },
  });
});

test("factory refuses missing paths and resumes only projects with a state file", () => {
  expect(() => factoryCommand.request(workspace, "missing.md", false)).toThrow(
    /no such path: .*missing\.md/u,
  );
  const project = join(workspace, "project");
  mkdirSync(join(project, ".factory"), { recursive: true });
  expect(() => factoryCommand.request(workspace, "project", false)).toThrow(
    /no \.factory\/state\.json/u,
  );
  writeFileSync(join(project, ".factory", "state.json"), "{}");
  expect(factoryCommand.request(workspace, "project", false)).toEqual({
    projectroot: project,
    entry: { kind: "resume" },
  });
});
