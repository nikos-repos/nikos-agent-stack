import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { workspace } from "../../test-workspace.ts";
import { factoryrequestfor } from "./factory.ts";

test("factory expands a tilde path but preserves a literal tilde in a plan filename", () => {
  const plan = join(workspace, "plan.md");
  const literal = join(workspace, "~plan.md");
  writeFileSync(plan, "plan");
  writeFileSync(literal, "other plan");
  const fromHome = relative(homedir(), plan);
  // Only the expansion's final path is inspected; even an unexpanded target stays in the workspace.
  const cwd = join(workspace, ...fromHome.split("/").map(() => "nested"));
  expect(factoryrequestfor(cwd, `~/${fromHome}`, false)).toEqual({
    projectroot: workspace,
    entry: { kind: "spec", value: plan },
  });
  expect(factoryrequestfor(workspace, "~plan.md", false)).toEqual({
    projectroot: workspace,
    entry: { kind: "spec", value: literal },
  });
});

test("factory refuses missing paths and resumes only projects with a state file", () => {
  expect(() => factoryrequestfor(workspace, "missing.md", false)).toThrow(
    /no such path: .*missing\.md/u,
  );
  const project = join(workspace, "project");
  mkdirSync(join(project, ".factory"), { recursive: true });
  expect(() => factoryrequestfor(workspace, "project", false)).toThrow(
    /no \.factory\/state\.json/u,
  );
  writeFileSync(join(project, ".factory", "state.json"), "{}");
  expect(factoryrequestfor(workspace, "project", false)).toEqual({
    projectroot: project,
    entry: { kind: "resume" },
  });
});
