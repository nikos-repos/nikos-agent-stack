import { afterEach, expect, test } from "bun:test";
import { join, relative } from "node:path";
import { workspace } from "../test-workspace.ts";
import type { Profiles, Store } from "./contract.ts";
import { profileDocument } from "./fixtures.ts";
import { createProfiles } from "./profiles.ts";
import { createStore } from "./store/index.ts";

const opened: Store[] = [];

afterEach(() => {
  for (const store of opened.splice(0)) store.close();
});

function profiles(readonly = false): Profiles {
  const store = createStore({ path: join(workspace, "omnipotence.sqlite"), readonly });
  opened.push(store);
  return createProfiles({ store });
}

test("a run profile applies process defaults, then the user, project and run patches in order", () => {
  const service = profiles();
  const root = join(workspace, "project");
  expect(service.snapshot(root, profileDocument, { schema: 1 })).toEqual({
    effective: profileDocument,
    userprofileversion: null,
    projectprofileversion: null,
  });
  expect(
    service.write("user", root, {
      schema: 1,
      instructions: ["user"],
      tools: { grep: true, edit: true },
    }),
  ).toMatchObject({ projectroot: "", version: 1 });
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
  expect(
    service.snapshot(root, defaults, { schema: 1, instructions: ["run"] }).effective.instructions,
  ).toEqual(["run"]);
  expect(() => service.snapshot(root, { schema: 2 }, { schema: 1 })).toThrow(
    "profile.defaults.schema: expected 1",
  );
  expect(() => service.snapshot(root, defaults, { schema: 2 })).toThrow(
    "profile.run.schema: expected 1",
  );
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
    expect(() => service.validate(document)).toThrow(message);
    expect(() => service.write("project", root, document)).toThrow(message);
  }
  expect(service.read("project", relative(process.cwd(), root))?.version).toBe(2);
});

test("a merge patch key named __proto__ stays data and never reaches the object prototype", () => {
  const service = profiles();
  const merged = service.previewMerge(
    "user",
    "",
    JSON.parse('{"metadata": {"__proto__": {"polluted": true}}}'),
  );
  const metadata = merged.metadata as object;
  expect(Object.getPrototypeOf(metadata)).toBe(Object.prototype);
  expect(Object.hasOwn(metadata, "__proto__")).toBe(true);
  expect(({} as Record<string, unknown>).polluted).toBeUndefined();
});

test("a profile merge uses the latest version and leaves no version behind when validation fails", () => {
  const service = profiles();
  const root = join(workspace, "project");
  expect(service.merge("project", `${root}/sub/..`, { instructions: ["first"] })).toMatchObject({
    projectroot: root,
    version: 1,
    document: { schema: 1, instructions: ["first"] },
  });
  const latest = service.write("project", root, profileDocument);
  expect(() => service.merge("project", root, { schema: null })).toThrow(
    "profile.schema: expected 1",
  );
  expect(service.read("project", root)).toEqual(latest);
  const merged = service.merge("project", `${root}/sub/..`, {
    tools: { grep: null },
    metadata: { tier: 2 },
  });
  expect(merged.version).toBe(3);
  expect(merged.document).toEqual({
    schema: 1,
    instructions: ["prefer small reviewed changes"],
    tools: { bash: true },
    processes: { "delivery.review": { reviewers: 1 } },
    metadata: { team: "core", tier: 2 },
  });
});

test("a readonly preview validates the would-be merge without writing a version", () => {
  const writer = profiles();
  const root = join(workspace, "project");
  const original = writer.write("project", root, { schema: 1, metadata: { team: "core" } });
  const reader = profiles(true);
  const patch = { metadata: { tier: 2 } };
  const preview = reader.previewMerge("project", `${root}/sub/..`, patch);
  expect(preview).toEqual({ schema: 1, metadata: { team: "core", tier: 2 } });
  expect(() => reader.previewMerge("project", root, { tools: [] })).toThrow(
    "profile.tools: expected object",
  );
  expect(reader.read("project", root)).toEqual(original);
  expect(writer.merge("project", root, patch)).toMatchObject({ version: 2, document: preview });
});

test("render returns the profile heading and canonical JSON", () => {
  const service = profiles();
  expect(service.render({ schema: 1, metadata: { z: true, a: false } })).toBe(
    'omnipotence profile\n{"metadata":{"a":false,"z":true},"schema":1}',
  );
  expect(() => service.render({ schema: 2 })).toThrow("profile.schema: expected 1");
});
