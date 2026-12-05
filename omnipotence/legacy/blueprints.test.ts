import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { workspace } from "../../test-workspace.ts";
import { blueprintservice } from "./blueprints.ts";
import { omnipotenceblueprintroot, omnipotencedbpath } from "./contracts.ts";
import { orchestrationstore } from "./store.ts";

const opened: orchestrationstore[] = [];

afterEach(() => {
  for (const store of opened.splice(0)) store.close();
});

function service(): { store: orchestrationstore; blueprints: blueprintservice } {
  const store = new orchestrationstore(omnipotencedbpath());
  opened.push(store);
  return { store, blueprints: new blueprintservice(store, omnipotenceblueprintroot()) };
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

// writes package `pack` at `version` with one process file; `manifest` replaces top-level manifest fields.
function pack(
  version: string,
  manifest: Record<string, unknown> = {},
  source = `export default "${version}";\n`,
): string {
  const directory = join(workspace, `pack-${version}`);
  mkdirSync(join(directory, "processes"), { recursive: true });
  writeFileSync(join(directory, "processes", "main.js"), source);
  writeFileSync(
    join(directory, "omnipotence.blueprint.json"),
    JSON.stringify({
      schema: 1,
      name: "pack",
      version,
      engine: ">=1.0.0",
      processes: [{ id: "pack.main", entry: "processes/main.js" }],
      hooks: [],
      files: { "processes/main.js": sha256(source) },
      config: {},
      migrations: [],
      ...manifest,
    }),
  );
  return directory;
}

function verdict(action: () => unknown): string {
  try {
    action();
  } catch (error) {
    return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  }
  return "accepted";
}

test("a dry run returns the install plan and installs nothing", () => {
  const { blueprints } = service();
  const source = pack("1.0.0");
  const plan = blueprints.install(source, { dryrun: true });
  expect(plan).toEqual({
    action: "install",
    name: "pack",
    version: "1.0.0",
    sourcepath: realpathSync(source),
    installpath: join(omnipotenceblueprintroot(), "pack", "1.0.0", plan.contenthash),
    contenthash: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  expect(existsSync(plan.installpath)).toBe(false);
  expect(blueprints.list()).toEqual([]);
});

test("an update carries the active config forward and applies the migration from the active version", () => {
  const { blueprints } = service();
  blueprints.install(pack("1.0.0", { config: { color: "red", size: 1 } }));
  const updated = blueprints.install(
    pack("2.0.0", {
      config: { color: "blue", shape: "round" },
      migrations: [{ from: "1.0.0", patch: { size: null, migrated: true } }],
    }),
  );
  expect(updated).toMatchObject({ version: "2.0.0", active: true });
  expect(updated.config).toEqual({ color: "red", shape: "round", migrated: true });
  expect(blueprints.active("pack")?.version).toBe("2.0.0");
});

test("rollback activates the previous version, and removing the active version activates the highest remaining one", () => {
  const { blueprints } = service();
  for (const version of ["1.0.0", "2.0.0", "3.0.0"]) blueprints.install(pack(version));
  const previous = blueprints.rollback("pack");
  expect(previous).toMatchObject({ version: "2.0.0", active: true });
  blueprints.remove("pack", "2.0.0");
  expect(existsSync(previous.installpath)).toBe(false);
  expect(blueprints.list().map(({ version, active }) => ({ version, active }))).toEqual([
    { version: "1.0.0", active: false },
    { version: "3.0.0", active: true },
  ]);
});

test("a version reinstalls idempotently but refuses different content", () => {
  const { blueprints } = service();
  const installed = blueprints.install(pack("1.0.0"));
  expect(blueprints.install(pack("1.0.0"))).toEqual(installed);
  expect(() => blueprints.install(pack("1.0.0", {}, "export default 'changed';\n"))).toThrow(
    "blueprint pack@1.0.0 content changed",
  );
  expect(blueprints.list()).toEqual([installed]);
});

test("install refuses a remote source and files that resolve outside the package, before copying anything", () => {
  const { blueprints } = service();
  writeFileSync(join(workspace, "outside.js"), "secret");
  const traversal = pack("1.0.0", { processes: [], files: { "../outside.js": sha256("secret") } });
  expect(() => blueprints.install(traversal)).toThrow(
    "blueprint file ../outside.js escapes package root",
  );
  const linked = pack("1.0.1", { processes: [], files: { "processes/link.js": sha256("secret") } });
  symlinkSync(join(workspace, "outside.js"), join(linked, "processes", "link.js"));
  expect(() => blueprints.install(linked)).toThrow(
    "blueprint file processes/link.js escapes package root",
  );
  expect(() => blueprints.install("https://example.invalid/pack")).toThrow(
    "blueprint source must be a local path",
  );
  expect(existsSync(omnipotenceblueprintroot())).toBe(false);
  expect(blueprints.list()).toEqual([]);
});

test("install refuses a blueprint that requires a newer engine", () => {
  const { blueprints } = service();
  expect(() => blueprints.install(pack("1.0.0", { engine: ">=99.0.0" }))).toThrow(
    "blueprint pack@1.0.0 requires engine >=99.0.0",
  );
});

test("install names the manifest field that is invalid", () => {
  const { blueprints } = service();
  const main = { id: "pack.main", entry: "processes/main.js" };
  const cases: [Record<string, unknown>, string][] = [
    [{ colour: "red" }, "TypeError: blueprint.colour: unknown field"],
    [{ schema: 2 }, "TypeError: blueprint.schema: expected 1"],
    [
      { files: { "processes/main.js": "not-a-digest" } },
      "TypeError: blueprint.files processes/main.js: expected sha256",
    ],
    [{ processes: [main, main] }, "TypeError: blueprint.processes duplicate id pack.main"],
    [
      { processes: [{ id: "pack.main", entry: "processes/other.js" }] },
      "TypeError: blueprint.processes entry processes/other.js is not declared in files",
    ],
  ];
  for (const [manifest, message] of cases) {
    expect(verdict(() => blueprints.install(pack("1.0.0", manifest)))).toBe(message);
  }
  expect(blueprints.list()).toEqual([]);
});

test("remove refuses a version pinned by an unfinished run and keeps its files", () => {
  const { store, blueprints } = service();
  const installed = blueprints.install(pack("1.0.0"));
  const run = store.createrun({
    processid: "pack.main",
    processversion: "1.0.0",
    processhash: "source",
    blueprintname: "pack",
    blueprintversion: "1.0.0",
    sessionid: null,
    mode: "babysit",
    input: {},
    maxturns: 1,
  });
  expect(() => blueprints.remove("pack", "1.0.0")).toThrow(
    `blueprint pack@1.0.0 is pinned by active run ${run.id}`,
  );
  expect(existsSync(join(installed.installpath, "processes", "main.js"))).toBe(true);
  expect(blueprints.list()).toEqual([installed]);
  store.transitionrun(run.id, "halted", null, "stopped");
  blueprints.remove("pack", "1.0.0");
  expect(existsSync(installed.installpath)).toBe(false);
  expect(blueprints.list()).toEqual([]);
});

test("doctor reports an installed blueprint file that went missing", () => {
  const { blueprints } = service();
  const installed = blueprints.install(pack("1.0.0"));
  expect(blueprints.doctor()).toEqual({ ok: true, issues: [] });
  rmSync(join(installed.installpath, "processes", "main.js"));
  expect(blueprints.doctor()).toEqual({
    ok: false,
    issues: [expect.stringContaining("processes/main.js")],
  });
});
