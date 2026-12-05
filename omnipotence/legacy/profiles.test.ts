import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { workspace } from "../../test-workspace.ts";
import { omnipotencedbpath } from "./contracts.ts";
import { mergepatch, profileservice } from "./profiles.ts";
import { orchestrationstore } from "./store.ts";

const opened: orchestrationstore[] = [];

afterEach(() => {
  for (const store of opened.splice(0)) store.close();
});

function profiles(): profileservice {
  const store = new orchestrationstore(omnipotencedbpath());
  opened.push(store);
  return new profileservice(store);
}

test("a run profile applies process defaults, then the user, project and run patches in order", () => {
  const service = profiles();
  const root = join(workspace, "project");
  service.write("user", "", {
    schema: 1,
    instructions: ["user"],
    tools: { grep: true, edit: true },
  });
  service.write("project", root, {
    schema: 1,
    tools: { edit: null, bash: true },
    metadata: { team: "core" },
  });
  const defaults = { schema: 1, instructions: ["default"], metadata: { team: "none", tier: 1 } };
  expect(service.snapshot(root, defaults, { schema: 1, metadata: { tier: null } })).toEqual({
    effective: {
      schema: 1,
      instructions: ["user"],
      tools: { grep: true, bash: true },
      metadata: { team: "core" },
    },
    userprofileversion: 1,
    projectprofileversion: 1,
  });
  expect(service.snapshot(join(workspace, "other"), { schema: 1 }, { schema: 1 })).toEqual({
    effective: { schema: 1, instructions: ["user"], tools: { grep: true, edit: true } },
    userprofileversion: 1,
    projectprofileversion: null,
  });
});

test("profile writes number each version per normalized project root and refuse invalid documents", () => {
  const service = profiles();
  const root = join(workspace, "project");
  expect(service.write("project", `${root}/sub/..`, { schema: 1 }).version).toBe(1);
  expect(service.write("project", root, { schema: 1, instructions: ["two"] })).toMatchObject({
    projectroot: root,
    version: 2,
    document: { schema: 1, instructions: ["two"] },
  });
  const cases: [unknown, string][] = [
    [{ schema: 1, colour: "red" }, "profile.colour: unknown field"],
    [{ schema: 2 }, "profile.schema: expected 1"],
    [{ schema: 1, instructions: [1] }, "profile.instructions: expected string array"],
    [{ schema: 1, tools: [] }, "profile.tools: expected object"],
  ];
  for (const [document, message] of cases) {
    expect(() => service.write("project", root, document)).toThrow(message);
  }
  expect(service.read("project", root)?.version).toBe(2);
});

test("a merge patch key named __proto__ stays data and never reaches the object prototype", () => {
  const merged = mergepatch({ schema: 1 }, JSON.parse('{"__proto__": {"polluted": true}}'));
  expect(Object.getPrototypeOf(merged)).toBe(Object.prototype);
  expect(Object.hasOwn(merged as object, "__proto__")).toBe(true);
  expect(({} as Record<string, unknown>).polluted).toBeUndefined();
});
