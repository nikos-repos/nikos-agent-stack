import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { assertenginecompatibility, hashcontent, hashfiles } from "./blueprints.ts";
import {
  defineprocess,
  emptyprofile,
  isterminal,
  jsonvalueof,
  objectrecord,
  stablejson,
  stringfield,
} from "./contracts.ts";
import type { jsonschema, jsonvalue, processcontext, processdefinition } from "./contracts.ts";
import type { orchestrationengine } from "./engine.ts";
import { definehook } from "./hooks.ts";
import type { hookdefinition, hookphase } from "./hooks.ts";
import type { blueprintrecord, orchestrationstore } from "./store.ts";

export interface loadsummary {
  blueprints: number;
  processes: number;
  hooks: number;
}

function entries(manifest: unknown, field: "processes" | "hooks"): Record<string, unknown>[] {
  const record = objectrecord<unknown>(manifest, "blueprint.manifest");
  const value = record[field];
  if (!Array.isArray(value)) throw new TypeError(`blueprint.manifest.${field}: expected array`);
  return value.map((entry, index) =>
    objectrecord<unknown>(entry, `blueprint.manifest.${field}[${index}]`),
  );
}

function verifiedsourcehash(blueprint: blueprintrecord): string {
  const manifest = objectrecord(blueprint.manifest, "blueprint.manifest");
  const { files, issues } = hashfiles(
    blueprint.installpath,
    objectrecord(manifest.files, "blueprint.files"),
  );
  if (issues.length > 0)
    throw new Error(`blueprint ${blueprint.name}@${blueprint.version} ${issues[0]}`);
  const actual = hashcontent(stablejson({ manifest: blueprint.manifest, files }));
  if (actual !== blueprint.contenthash) {
    throw new Error(
      `blueprint ${blueprint.name}@${blueprint.version} registry content hash mismatch`,
    );
  }
  return actual;
}

function processvalue(
  value: unknown,
  manifestid: string,
  blueprintname: string,
  blueprintversion: string,
  active: boolean,
  profiledefaults: jsonvalue,
  sourcehash: string,
): Readonly<processdefinition> {
  const record = objectrecord<unknown>(value, `process ${manifestid}`);
  const id = stringfield(record, "id", `process ${manifestid}`);
  if (id !== manifestid)
    throw new Error(`process export ${id} does not match manifest id ${manifestid}`);
  const version = stringfield(record, "version", `process ${manifestid}`);
  if (typeof record.run !== "function")
    throw new TypeError(`process ${manifestid}.run: expected function`);
  const run = record.run as (context: processcontext, input: unknown) => Promise<unknown>;
  return defineprocess({
    id,
    version,
    maxturns: typeof record.maxturns === "number" ? record.maxturns : undefined,
    input: record.input as jsonschema,
    output: record.output as jsonschema,
    blueprint: { name: blueprintname, version: blueprintversion },
    active,
    profiledefaults,
    sourcehash,
    run,
  });
}

function hookvalue(
  value: unknown,
  manifestid: string,
  blueprintname: string,
  blueprintversion: string,
  active: boolean,
): Readonly<hookdefinition> {
  const record = objectrecord<unknown>(value, `hook ${manifestid}`);
  const id = stringfield(record, "id", `hook ${manifestid}`);
  if (id !== manifestid)
    throw new Error(`hook export ${id} does not match manifest id ${manifestid}`);
  if (typeof record.run !== "function")
    throw new TypeError(`hook ${manifestid}.run: expected function`);
  const run = record.run as hookdefinition["run"];
  return definehook({
    id,
    version: stringfield(record, "version", `hook ${manifestid}`),
    phase: stringfield(record, "phase", `hook ${manifestid}`) as hookphase,
    priority: typeof record.priority === "number" ? record.priority : undefined,
    timeoutms: record.timeoutms as number,
    blueprint: { name: blueprintname, version: blueprintversion },
    active,
    run,
  });
}

/**
 * @cc [label:product] blueprint-import-identity
 * An install directory only ever holds one content: installs go to a directory named by the content
 * hash, and an installed version is never rewritten in place. So the process module cache cannot mix
 * two contents of a blueprint, and a reinstall loads without a restart. Imports that leave the
 * install directory are outside this guarantee. The registry holds one content per name@version:
 * install re-reads the record under the registry write lock, refuses different content with
 * `content changed`, returns an identical concurrent install, and removes the losing directory.
 */
async function loadentry(installpath: string, entry: Record<string, unknown>): Promise<unknown> {
  const path = stringfield(entry, "entry", "blueprint entry");
  const exportname = typeof entry.export === "string" ? entry.export : "default";
  // blueprint modules come from the runtime registry, so no static import path exists.
  const module = objectrecord<unknown>(
    await import(pathToFileURL(join(installpath, path)).href),
    `module ${path}`,
  );
  if (!Object.hasOwn(module, exportname))
    throw new Error(`module ${path} has no export ${exportname}`);
  return module[exportname];
}

export async function loadactiveblueprints(
  store: orchestrationstore,
  engine: orchestrationengine,
): Promise<loadsummary> {
  let blueprintcount = 0;
  let processcount = 0;
  let hookcount = 0;
  const pinned = new Set(
    store
      .listruns()
      .filter((run) => !isterminal(run.status))
      .filter((run) => run.blueprintname !== null && run.blueprintversion !== null)
      .map((run) => `${run.blueprintname}@${run.blueprintversion}`),
  );
  const required = store
    .listblueprints()
    .filter((record) => record.active || pinned.has(`${record.name}@${record.version}`));
  for (const blueprint of required) {
    assertenginecompatibility(blueprint.manifest, blueprint.name, blueprint.version);
  }
  for (const blueprint of required) {
    blueprintcount += 1;
    const manifest = objectrecord<unknown>(blueprint.manifest, "blueprint.manifest");
    const profile = manifest.profile;
    const profiledefaults =
      profile === undefined || profile === null
        ? emptyprofile()
        : jsonvalueof(profile, "blueprint.profile");
    const sourcehash = verifiedsourcehash(blueprint);
    for (const entry of entries(blueprint.manifest, "processes")) {
      const id = stringfield(entry, "id", "blueprint process");
      engine.register(
        processvalue(
          await loadentry(blueprint.installpath, entry),
          id,
          blueprint.name,
          blueprint.version,
          blueprint.active,
          profiledefaults,
          sourcehash,
        ),
      );
      processcount += 1;
    }
    for (const entry of entries(blueprint.manifest, "hooks")) {
      const id = stringfield(entry, "id", "blueprint hook");
      engine.hooks.register(
        hookvalue(
          await loadentry(blueprint.installpath, entry),
          id,
          blueprint.name,
          blueprint.version,
          blueprint.active,
        ),
      );
      hookcount += 1;
    }
  }
  return { blueprints: blueprintcount, processes: processcount, hooks: hookcount };
}
