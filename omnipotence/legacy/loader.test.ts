import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { workspace } from "../../test-workspace.ts";
import { blueprintservice } from "./blueprints.ts";
import { omnipotenceblueprintroot, omnipotencedbpath } from "./contracts.ts";
import { orchestrationengine } from "./engine.ts";
import type { advanceresult } from "./engine.ts";
import { loadactiveblueprints } from "./loader.ts";
import { orchestrationstore } from "./store.ts";
import type { blueprintrecord } from "./store.ts";

const opened: orchestrationstore[] = [];

afterEach(() => {
  for (const store of opened.splice(0)) store.close();
});

// one store and engine per call, the way each omp or CLI process opens its own.
function open(): { store: orchestrationstore; engine: orchestrationengine } {
  const store = new orchestrationstore(omnipotencedbpath());
  opened.push(store);
  return { store, engine: new orchestrationengine(store) };
}

const pinghook = `export default { id: "pack.ping", version: "1.0.0", phase: "run_start", timeoutms: 1000, async run() { return "pong"; } };\n`;

// installs package `pack` at `version`: its process asks its own hook, then waits on one task.
// `exports` replaces the hook module or the id the process module exports; the manifest stays the same.
function install(
  store: orchestrationstore,
  version: string,
  exports: { hook?: string; processid?: string } = {},
): blueprintrecord {
  const { hook = pinghook, processid = "pack.echo" } = exports;
  const source = `export default {
	id: "${processid}", version: "${version}", input: { type: "object" }, output: { type: "object" },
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
      files: Object.fromEntries(
        Object.entries(files).map(([path, text]) => [
          path,
          createHash("sha256").update(text).digest("hex"),
        ]),
      ),
      migrations: [],
    }),
  );
  return new blueprintservice(store, omnipotenceblueprintroot()).install(directory);
}

function finish(engine: orchestrationengine, waiting: advanceresult): Promise<advanceresult> {
  if (waiting.status !== "waiting")
    throw new Error(`expected a waiting run, got ${waiting.status}`);
  const [effect] = waiting.effects;
  return engine.posteffect({
    rootrunid: waiting.run.id,
    runid: effect.runid,
    effectid: effect.id,
    fence: effect.fence,
    inputhash: effect.inputhash,
    status: "ok",
    value: "done",
  });
}

test("loads the active blueprint's processes and hooks so a run can use them", async () => {
  const { store, engine } = open();
  install(store, "1.0.0");
  expect(await loadactiveblueprints(store, engine)).toEqual({
    blueprints: 1,
    processes: 1,
    hooks: 1,
  });
  const waiting = await engine.start({
    processid: "pack.echo",
    sessionid: null,
    mode: "babysit",
    input: { n: 1 },
  });
  expect(await finish(engine, waiting)).toMatchObject({
    status: "completed",
    output: { version: "1.0.0", hook: "pong", task: "done" },
  });
});

test("a restarted engine keeps an inactive version loaded while a run is pinned to it", async () => {
  const before = open();
  install(before.store, "1.0.0");
  await loadactiveblueprints(before.store, before.engine);
  const pinned = await before.engine.start({
    processid: "pack.echo",
    sessionid: null,
    mode: "babysit",
    input: {},
  });
  install(before.store, "2.0.0");
  const after = open();
  expect(await loadactiveblueprints(after.store, after.engine)).toEqual({
    blueprints: 2,
    processes: 2,
    hooks: 2,
  });
  expect(await finish(after.engine, pinned)).toMatchObject({
    status: "completed",
    output: { version: "1.0.0" },
  });
  const fresh = await after.engine.start({
    processid: "pack.echo",
    sessionid: null,
    mode: "babysit",
    input: {},
  });
  expect(fresh.run.blueprintversion).toBe("2.0.0");
});

test("refuses to load, or even run, a blueprint file that changed after install", async () => {
  const { store, engine } = open();
  const installed = install(store, "1.0.0");
  const file = join(installed.installpath, "process.js");
  const marker = join(workspace, "tampered-module-ran");
  appendFileSync(
    file,
    `import { writeFileSync as mark } from "node:fs";\nmark(${JSON.stringify(marker)}, "ran");\n`,
  );
  const error = await loadactiveblueprints(store, engine).catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(Error);
  expect(error).toMatchObject({ message: "blueprint pack@1.0.0 file process.js hash mismatch" });
  expect(engine.listprocesses()).toEqual([]);
  expect(existsSync(marker)).toBe(false);
  // the tampered file only exists in this test's workspace, so it can only be imported dynamically. it does
  // run once imported, so the absent marker above means the loader never imported it.
  await import(pathToFileURL(file).href);
  expect(existsSync(marker)).toBe(true);
});

test("refuses exports that differ from their manifest entry or give a hook no timeout", async () => {
  const cases: [string, { hook?: string; processid?: string }, string][] = [
    [
      "1.0.0",
      { processid: "pack.other" },
      "process export pack.other does not match manifest id pack.echo",
    ],
    [
      "1.0.1",
      { hook: pinghook.replace(" timeoutms: 1000,", "") },
      "hook.timeoutms: expected integer from 1 to 60000",
    ],
  ];
  for (const [version, exports, message] of cases) {
    const { store, engine } = open();
    install(store, version, exports);
    const error = await loadactiveblueprints(store, engine).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ message });
  }
});
