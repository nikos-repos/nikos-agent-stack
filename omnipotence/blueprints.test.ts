import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { workspace } from "../test-workspace.ts";
import { createBlueprints } from "./blueprints.ts";
import type { BlueprintRecord, Blueprints, JsonValue, Store } from "./contract.ts";
import { stableJson } from "./schema.ts";
import { createStore } from "./store/index.ts";

const engineVersion = "3.0.0";
const opened: Store[] = [];

afterEach(() => {
  for (const store of opened.splice(0)) store.close();
});

function installRoot(): string {
  return join(workspace, "state", "blueprints");
}

// one store and blueprints per call, the way each omp or CLI process opens its own.
function open(): { store: Store; blueprints: Blueprints } {
  const store = createStore({ path: join(workspace, "state", "omnipotence.sqlite") });
  opened.push(store);
  return {
    store,
    blueprints: createBlueprints({ store, installRoot: installRoot(), engineVersion }),
  };
}

// an install runs synchronously, so no public call lands between its registry check and its registry
// write. this store runs `rival` just before each blueprint write, where a concurrent installer would.
function racedStore(store: Store, rival: () => unknown): Store {
  return new Proxy(store, {
    get(target, key) {
      if (key === "writeBlueprint") {
        return (...args: Parameters<Store["writeBlueprint"]>) => {
          rival();
          return target.writeBlueprint(...args);
        };
      }
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

// registers pack@1.0.0 straight into the store, with no files, under the content hash load expects of `manifest`.
function register(store: Store, manifest: Record<string, JsonValue>): void {
  store.writeBlueprint({
    name: "pack",
    version: "1.0.0",
    sourcepath: join(workspace, "pack-1.0.0"),
    installpath: join(installRoot(), "pack", "1.0.0"),
    contenthash: sha256(stableJson({ manifest, files: {} })),
    manifest,
    active: true,
    config: {},
  });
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

const pingHook = `export default { id: "pack.ping", version: "1.0.0", phase: "run_start", timeoutms: 1000, async run() { return "pong"; } };\n`;

// installs package `pack` at `version`: its process asks its own hook, then waits on one task.
// `exports` replaces the hook module or the id the process module exports; the manifest stays the same.
function installLoadable(
  blueprints: Blueprints,
  version: string,
  exports: { hook?: string; processId?: string } = {},
): BlueprintRecord {
  const { hook = pingHook, processId = "pack.echo" } = exports;
  const source = `export default {
	id: "${processId}", version: "${version}", input: { type: "object" }, output: { type: "object" },
	async run(ctx, input) {
		const hook = await ctx.hook("ping", "pack.ping", null);
		return { version: "${version}", hook, task: await ctx.task("work", input) };
	},
};\n`;
  const directory = join(workspace, `pack-${version}`);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "process.js"), source);
  writeFileSync(join(directory, "hook.js"), hook);
  const files = { "process.js": source, "hook.js": hook };
  writeFileSync(
    join(directory, "omnipotence.blueprint.json"),
    JSON.stringify({
      schema: 1,
      name: "pack",
      version,
      engine: ">=1.0.0",
      processes: [{ id: "pack.echo", entry: "process.js" }],
      hooks: [{ id: "pack.ping", entry: "hook.js" }],
      files: Object.fromEntries(Object.entries(files).map(([path, text]) => [path, sha256(text)])),
      migrations: [],
    }),
  );
  return blueprints.install(directory);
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
  const { blueprints } = open();
  const source = pack("1.0.0");
  const plan = blueprints.install(source, { dryrun: true });
  expect(plan).toEqual({
    action: "install",
    name: "pack",
    version: "1.0.0",
    sourcepath: realpathSync(source),
    installpath: join(installRoot(), "pack", "1.0.0", plan.contenthash),
    contenthash: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  expect(existsSync(plan.installpath)).toBe(false);
  expect(blueprints.list()).toEqual([]);
});

test("an update carries the active config forward and applies the migration from the active version", () => {
  const { blueprints } = open();
  blueprints.install(pack("1.0.0", { config: { color: "red", size: 1 } }));
  const updated = blueprints.install(
    pack("2.0.0", {
      config: { color: "blue", shape: "round" },
      migrations: [{ from: "1.0.0", patch: { size: null, migrated: true } }],
    }),
  );
  expect(updated).toMatchObject({ version: "2.0.0", active: true });
  expect(updated.config).toEqual({ color: "red", shape: "round", migrated: true });
  expect(blueprints.list("pack").find((record) => record.active)?.version).toBe("2.0.0");
});

test("rollback activates the previous version, and removing the active version activates the highest remaining one", () => {
  const { blueprints } = open();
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

test("a version reinstalls idempotently and refuses different content, also from a concurrent installer", () => {
  const { store, blueprints } = open();
  const installed = blueprints.install(pack("1.0.0"));
  expect(blueprints.install(pack("1.0.0"))).toEqual(installed);
  expect(() => blueprints.install(pack("1.0.0", {}, "export default 'changed';\n"))).toThrow(
    "blueprint pack@1.0.0 content changed",
  );
  expect(blueprints.list()).toEqual([installed]);
  // an installer on a second install root lands its directory, then finds the rival's record.
  const source = pack("2.0.0");
  const otherRoot = join(workspace, "other-blueprints");
  const loser = createBlueprints({
    store: racedStore(store, () => blueprints.install(source)),
    installRoot: otherRoot,
    engineVersion,
  });
  const winner = loser.install(source);
  expect(store.getBlueprint("pack", "2.0.0")).toEqual(winner);
  expect(winner.installpath).toBe(join(installRoot(), "pack", "2.0.0", winner.contenthash));
  expect(existsSync(join(otherRoot, "pack", "2.0.0", winner.contenthash))).toBe(false);
  // a rival with different content wins the registry write: the loser refuses and removes its directory.
  const contested = pack("3.0.0");
  const rivals: BlueprintRecord[] = [];
  const outbid = createBlueprints({
    store: racedStore(store, () =>
      rivals.push(blueprints.install(pack("3.0.0", {}, "export default 'rival';\n"))),
    ),
    installRoot: otherRoot,
    engineVersion,
  });
  const losing = outbid.install(contested, { dryrun: true }).installpath;
  expect(() => outbid.install(contested)).toThrow("blueprint pack@3.0.0 content changed");
  expect(store.getBlueprint("pack", "3.0.0")).toEqual(rivals[0]);
  expect(existsSync(losing)).toBe(false);
});

test("install refuses a remote source and files that resolve outside the package, before copying anything", () => {
  const { blueprints } = open();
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
  expect(existsSync(installRoot())).toBe(false);
  expect(blueprints.list()).toEqual([]);
});

test("install refuses a declared file named __proto__ as missing", () => {
  const { blueprints } = open();
  const main = `export default "1.0.0";\n`;
  const source = pack("1.0.0", {
    files: JSON.parse(`{"processes/main.js":"${sha256(main)}","__proto__":"${sha256("asset")}"}`),
  });
  writeFileSync(join(source, "__proto__"), "asset");
  expect(verdict(() => blueprints.install(source))).toBe(
    "Error: blueprint file __proto__ is missing",
  );
  expect(blueprints.list()).toEqual([]);
});

test("install and load refuse a blueprint that requires a newer engine", async () => {
  const { store, blueprints } = open();
  expect(() => blueprints.install(pack("1.0.0", { engine: ">=99.0.0" }))).toThrow(
    "blueprint pack@1.0.0 requires engine >=99.0.0, current engine 3.0.0",
  );
  blueprints.install(pack("1.0.1", { engine: ">=3.0.0" }));
  const older = createBlueprints({ store, installRoot: installRoot(), engineVersion: "2.9.9" });
  const error = await older.loadActive().catch((cause: unknown) => cause);
  expect(error).toMatchObject({
    message: "blueprint pack@1.0.1 requires engine >=3.0.0, current engine 2.9.9",
  });
});

test("install names the manifest field that is invalid", () => {
  const { blueprints } = open();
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
  const { store, blueprints } = open();
  const installed = blueprints.install(pack("1.0.0"));
  const run = store.createRun({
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
  store.transitionRun(run.id, "halted", null, "stopped");
  blueprints.remove("pack", "1.0.0");
  expect(existsSync(installed.installpath)).toBe(false);
  expect(blueprints.list()).toEqual([]);
});

test("doctor reports an installed blueprint file that went missing", () => {
  const { blueprints } = open();
  const installed = blueprints.install(pack("1.0.0"));
  expect(blueprints.doctor()).toEqual({ ok: true, issues: [] });
  rmSync(join(installed.installpath, "processes", "main.js"));
  expect(blueprints.doctor()).toEqual({
    ok: false,
    issues: [expect.stringContaining("processes/main.js")],
  });
});

test("loads the active blueprint's processes and hooks as definitions for the caller to register", async () => {
  const { blueprints } = open();
  const installed = installLoadable(blueprints, "1.0.0");
  const loaded = await blueprints.loadActive();
  expect(loaded.summary).toEqual({ blueprints: 1, processes: 1, hooks: 1 });
  expect(loaded.processes).toEqual([
    {
      id: "pack.echo",
      version: "1.0.0",
      maxturns: 64,
      input: { type: "object" },
      output: { type: "object" },
      blueprint: { name: "pack", version: "1.0.0" },
      active: true,
      profiledefaults: { schema: 1 },
      sourcehash: installed.contenthash,
      run: expect.any(Function),
    },
  ]);
  expect(loaded.hooks).toEqual([
    {
      id: "pack.ping",
      version: "1.0.0",
      phase: "run_start",
      priority: 100,
      timeoutms: 1000,
      blueprint: { name: "pack", version: "1.0.0" },
      active: true,
      run: expect.any(Function),
    },
  ]);
  expect(await loaded.hooks[0].run(null, new AbortController().signal)).toBe("pong");
  // different content of the same version installs to its own directory, so the module cache cannot serve the old one.
  blueprints.remove("pack", "1.0.0");
  installLoadable(blueprints, "1.0.0", {
    hook: pingHook.replace("timeoutms: 1000", "timeoutms: 2000"),
  });
  expect((await blueprints.loadActive()).hooks.map((hook) => hook.timeoutms)).toEqual([2000]);
});

test("a reopened store keeps an inactive version loaded only while an unfinished run is pinned to it", async () => {
  const before = open();
  installLoadable(before.blueprints, "1.0.0");
  const pinned = before.store.createRun({
    processid: "pack.echo",
    processversion: "1.0.0",
    processhash: "source",
    blueprintname: "pack",
    blueprintversion: "1.0.0",
    sessionid: null,
    mode: "babysit",
    input: {},
    maxturns: 1,
  });
  installLoadable(before.blueprints, "2.0.0");
  const after = open();
  const loaded = await after.blueprints.loadActive();
  expect(loaded.summary).toEqual({ blueprints: 2, processes: 2, hooks: 2 });
  expect(loaded.processes.map(({ version, active }) => ({ version, active }))).toEqual([
    { version: "1.0.0", active: false },
    { version: "2.0.0", active: true },
  ]);
  expect(loaded.hooks.map(({ blueprint, active }) => ({ blueprint, active }))).toEqual([
    { blueprint: { name: "pack", version: "1.0.0" }, active: false },
    { blueprint: { name: "pack", version: "2.0.0" }, active: true },
  ]);
  after.store.transitionRun(pinned.id, "halted", null, "stopped");
  expect((await after.blueprints.loadActive()).summary).toEqual({
    blueprints: 1,
    processes: 1,
    hooks: 1,
  });
});

test("refuses to load, or even run, a blueprint file that changed after install", async () => {
  const { blueprints } = open();
  const installed = installLoadable(blueprints, "1.0.0");
  const file = join(installed.installpath, "process.js");
  const marker = join(workspace, "tampered-module-ran");
  appendFileSync(
    file,
    `import { writeFileSync as mark } from "node:fs";\nmark(${JSON.stringify(marker)}, "ran");\n`,
  );
  const error = await blueprints.loadActive().catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(Error);
  expect(error).toMatchObject({ message: "blueprint pack@1.0.0 file process.js hash mismatch" });
  expect(existsSync(marker)).toBe(false);
  // the tampered file only exists in this test's workspace, so it can only be imported dynamically. it does
  // run once imported, so the absent marker above means the loader never imported it.
  await import(pathToFileURL(file).href);
  expect(existsSync(marker)).toBe(true);
});

test("load checks a registered manifest against its content hash before reading its entries", async () => {
  const { store, blueprints } = open();
  const { installedat: _installedat, ...installed } = blueprints.install(pack("1.0.0"));
  store.writeBlueprint({
    ...installed,
    manifest: { ...(installed.manifest as Record<string, JsonValue>), processes: null },
  });
  const error = await blueprints.loadActive().catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(Error);
  expect(error).toMatchObject({ message: "blueprint pack@1.0.0 registry content hash mismatch" });
});

test("load reports a registered manifest's malformed entry list under blueprint.manifest", async () => {
  const { store, blueprints } = open();
  register(store, {
    schema: 1,
    name: "pack",
    version: "1.0.0",
    engine: ">=1.0.0",
    files: {},
    processes: null,
    hooks: [],
    migrations: [],
  });
  const error = await blueprints.loadActive().catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(TypeError);
  expect(error).toMatchObject({ message: "blueprint.manifest.processes: expected array" });
});

test("load needs no install-only manifest field: a record without entries, files or migrations loads empty", async () => {
  const { store, blueprints } = open();
  register(store, {
    schema: 1,
    name: "pack",
    version: "1.0.0",
    engine: ">=1.0.0",
    files: {},
    processes: [],
    hooks: [],
  });
  expect(await blueprints.loadActive()).toEqual({
    processes: [],
    hooks: [],
    summary: { blueprints: 1, processes: 0, hooks: 0 },
  });
});

test("refuses exports that differ from their manifest entry or give a hook no timeout", async () => {
  const cases: [string, { hook?: string; processId?: string }, string][] = [
    [
      "1.0.0",
      { processId: "pack.other" },
      "process export pack.other does not match manifest id pack.echo",
    ],
    [
      "1.0.1",
      { hook: pingHook.replace(" timeoutms: 1000,", "") },
      "hook.timeoutms: expected integer from 1 to 60000",
    ],
  ];
  for (const [version, exports, message] of cases) {
    const { blueprints } = open();
    installLoadable(blueprints, version, exports);
    const error = await blueprints.loadActive().catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ message });
  }
});
