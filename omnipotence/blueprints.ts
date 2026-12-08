// Blueprint packages: one manifest parser behind install, doctor and load. Install copies a verified package
// into a directory named by its content hash and records it in the registry; load verifies the active and
// pinned versions again and imports them as definitions the caller registers.
import { createHash, randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import type {
  BlueprintPlan,
  BlueprintRecord,
  Blueprints,
  CreateBlueprints,
  DoctorReport,
  HookDefinition,
  HookPhase,
  InstallOptions,
  JsonSchema,
  JsonValue,
  LoadedBlueprints,
  ProcessContext,
  ProcessDefinition,
  Store,
} from "./contract.ts";
import { errorMessage } from "./errors.ts";
import {
  assertProcessId,
  assertVersion,
  compareVersions,
  defineHook,
  defineProcess,
  emptyProfile,
  isTerminal,
  mergePatch,
  objectRecord,
  parseJson,
  stableJson,
  stringField,
} from "./schema.ts";

/**
 * A manifest read strictly, as install and doctor read it. `document` is the parsed manifest itself: the registry
 * stores it and the content hash covers it. The loader reads registry records leniently instead (`registryEntries`).
 */
interface Manifest {
  document: Record<string, JsonValue>;
  name: string;
  version: string;
  /** declared path to sha-256, in manifest order. */
  files: Record<string, JsonValue>;
  config: JsonValue;
  migrations: { from: string; patch: JsonValue }[];
}

const manifestFileName = "omnipotence.blueprint.json";
const manifestFields: Record<string, true> = {
  schema: true,
  name: true,
  version: true,
  engine: true,
  processes: true,
  hooks: true,
  files: true,
  config: true,
  profile: true,
  migrations: true,
};

function escapesRoot(root: string, path: string): boolean {
  const offset = relative(root, path);
  return offset === ".." || offset.startsWith(`..${sep}`) || isAbsolute(offset);
}

function contentHash(manifest: JsonValue, files: Record<string, string>): string {
  return createHash("sha256").update(stableJson({ manifest, files })).digest("hex");
}

// the one check every declared blueprint file passes at install, doctor, and load: inside the
// package root even after symlinks resolve, a regular file, and matching its sha-256.
function hashFiles(
  root: string,
  declared: Record<string, JsonValue>,
): { files: Record<string, string>; issues: string[] } {
  const files: Record<string, string> = {};
  const issues: string[] = [];
  for (const [path, expected] of Object.entries(declared)) {
    const absolute = resolve(root, path);
    if (isAbsolute(path) || escapesRoot(root, absolute)) {
      issues.push(`file ${path} escapes package root`);
      continue;
    }
    if (!existsSync(absolute)) {
      issues.push(`file ${path} is missing`);
      continue;
    }
    const real = realpathSync(absolute);
    if (escapesRoot(root, real)) {
      issues.push(`file ${path} escapes package root`);
      continue;
    }
    if (!statSync(real).isFile()) {
      issues.push(`file ${path} is not a regular file`);
      continue;
    }
    const actual = createHash("sha256").update(readFileSync(real)).digest("hex");
    if (actual !== expected) {
      issues.push(`file ${path} hash mismatch`);
      continue;
    }
    files[path] = actual;
  }
  return { files, issues };
}

// validates one entry group strictly and returns its entry paths.
function declaredEntries(
  document: Record<string, JsonValue>,
  group: "processes" | "hooks",
): string[] {
  const entries = document[group];
  if (!Array.isArray(entries)) throw new TypeError(`blueprint.${group}: expected array`);
  const ids = new Set<string>();
  return entries.map((value, index) => {
    const path = `blueprint.${group}[${index}]`;
    const entry = objectRecord(value, path);
    for (const key of Object.keys(entry)) {
      if (key !== "id" && key !== "entry" && key !== "export") {
        throw new TypeError(`${path}.${key}: unknown field`);
      }
    }
    const id = stringField(entry, "id", path);
    assertProcessId(id);
    if (ids.has(id)) throw new TypeError(`blueprint.${group} duplicate id ${id}`);
    ids.add(id);
    const file = stringField(entry, "entry", path);
    if (entry.export !== undefined && typeof entry.export !== "string") {
      throw new TypeError(`${path}.export: expected string`);
    }
    return file;
  });
}

function parseManifest(value: JsonValue): Manifest {
  const document = objectRecord(value, "blueprint");
  for (const key of Object.keys(document)) {
    if (!Object.hasOwn(manifestFields, key)) throw new TypeError(`blueprint.${key}: unknown field`);
  }
  if (document.schema !== 1) throw new TypeError("blueprint.schema: expected 1");
  const name = stringField(document, "name", "blueprint");
  try {
    assertProcessId(name);
  } catch {
    throw new TypeError("blueprint.name: expected lowercase identifier");
  }
  const version = stringField(document, "version", "blueprint");
  assertVersion(version, "blueprint.version");
  const engine = stringField(document, "engine", "blueprint");
  if (!/^>=\d+\.\d+\.\d+$/.test(engine))
    throw new TypeError("blueprint.engine: expected minimum semantic version");
  const entries = {
    processes: declaredEntries(document, "processes"),
    hooks: declaredEntries(document, "hooks"),
  };

  const files = objectRecord(document.files, "blueprint.files");
  for (const [path, expected] of Object.entries(files)) {
    if (typeof expected !== "string" || !/^[a-f0-9]{64}$/.test(expected)) {
      throw new TypeError(`blueprint.files ${path}: expected sha256`);
    }
  }
  for (const group of ["processes", "hooks"] as const) {
    for (const path of entries[group]) {
      if (!Object.hasOwn(files, path))
        throw new TypeError(`blueprint.${group} entry ${path} is not declared in files`);
    }
  }
  const config = document.config ?? {};
  objectRecord(config, "blueprint.config");
  if (document.profile !== undefined) objectRecord(document.profile, "blueprint.profile");
  if (!Array.isArray(document.migrations))
    throw new TypeError("blueprint.migrations: expected array");
  const migrations = document.migrations.map((value, index) => {
    const migration = objectRecord(value, `blueprint.migrations[${index}]`);
    for (const key of Object.keys(migration)) {
      if (key !== "from" && key !== "patch") {
        throw new TypeError(`blueprint.migrations[${index}].${key}: unknown field`);
      }
    }
    const from = stringField(migration, "from", `blueprint.migrations[${index}]`);
    assertVersion(from, "blueprint.migration.from");
    return { from, patch: objectRecord(migration.patch, `blueprint.migrations[${index}].patch`) };
  });
  return { document, name, version, files, config, migrations };
}

// the loader reads a registry record as the legacy loader did, not through `parseManifest`: paths sit under
// `blueprint.manifest`, and fields only install needs, such as `migrations`, may be absent.
function registryEntries(
  manifest: Record<string, JsonValue>,
  group: "processes" | "hooks",
): Record<string, JsonValue>[] {
  const value = manifest[group];
  if (!Array.isArray(value)) throw new TypeError(`blueprint.manifest.${group}: expected array`);
  return value.map((entry, index) => objectRecord(entry, `blueprint.manifest.${group}[${index}]`));
}

function verifiedSourceHash(
  blueprint: BlueprintRecord,
  manifest: Record<string, JsonValue>,
): string {
  const { files, issues } = hashFiles(
    blueprint.installpath,
    objectRecord(manifest.files, "blueprint.files"),
  );
  if (issues.length > 0)
    throw new Error(`blueprint ${blueprint.name}@${blueprint.version} ${issues[0]}`);
  const actual = contentHash(blueprint.manifest, files);
  if (actual !== blueprint.contenthash) {
    throw new Error(
      `blueprint ${blueprint.name}@${blueprint.version} registry content hash mismatch`,
    );
  }
  return actual;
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
async function loadEntry(installPath: string, entry: Record<string, JsonValue>): Promise<unknown> {
  const path = stringField(entry, "entry", "blueprint entry");
  const exportName = typeof entry.export === "string" ? entry.export : "default";
  // blueprint modules come from the runtime registry, so no static import path exists.
  const module = objectRecord<unknown>(
    await import(pathToFileURL(join(installPath, path)).href),
    `module ${path}`,
  );
  if (!Object.hasOwn(module, exportName))
    throw new Error(`module ${path} has no export ${exportName}`);
  return module[exportName];
}

function processValue(
  value: unknown,
  manifestId: string,
  blueprint: BlueprintRecord,
  profileDefaults: JsonValue,
  sourceHash: string,
): Readonly<ProcessDefinition> {
  const record = objectRecord<unknown>(value, `process ${manifestId}`);
  const id = stringField(record, "id", `process ${manifestId}`);
  if (id !== manifestId)
    throw new Error(`process export ${id} does not match manifest id ${manifestId}`);
  const version = stringField(record, "version", `process ${manifestId}`);
  if (typeof record.run !== "function")
    throw new TypeError(`process ${manifestId}.run: expected function`);
  const run = record.run as (context: ProcessContext, input: unknown) => Promise<unknown>;
  return defineProcess({
    id,
    version,
    maxturns: typeof record.maxturns === "number" ? record.maxturns : undefined,
    input: record.input as JsonSchema,
    output: record.output as JsonSchema,
    blueprint: { name: blueprint.name, version: blueprint.version },
    active: blueprint.active,
    profiledefaults: profileDefaults,
    sourcehash: sourceHash,
    run,
  });
}

function hookValue(
  value: unknown,
  manifestId: string,
  blueprint: BlueprintRecord,
): Readonly<HookDefinition> {
  const record = objectRecord<unknown>(value, `hook ${manifestId}`);
  const id = stringField(record, "id", `hook ${manifestId}`);
  if (id !== manifestId)
    throw new Error(`hook export ${id} does not match manifest id ${manifestId}`);
  if (typeof record.run !== "function")
    throw new TypeError(`hook ${manifestId}.run: expected function`);
  const run = record.run as HookDefinition["run"];
  return defineHook({
    id,
    version: stringField(record, "version", `hook ${manifestId}`),
    phase: stringField(record, "phase", `hook ${manifestId}`) as HookPhase,
    priority: typeof record.priority === "number" ? record.priority : undefined,
    timeoutms: record.timeoutms as number,
    blueprint: { name: blueprint.name, version: blueprint.version },
    active: blueprint.active,
    run,
  });
}

class BlueprintService implements Blueprints {
  private readonly store: Store;
  private readonly installRoot: string;
  private readonly engineVersion: string;

  constructor(deps: { store: Store; installRoot: string; engineVersion: string }) {
    this.store = deps.store;
    this.installRoot = resolve(deps.installRoot);
    this.engineVersion = deps.engineVersion;
  }

  private assertCompatible(manifestValue: JsonValue, name: string, version: string): void {
    const manifest = objectRecord(manifestValue, "blueprint.manifest");
    const engine = stringField(manifest, "engine", "blueprint");
    const minimum = /^>=(\d+\.\d+\.\d+)$/.exec(engine)?.[1];
    if (!minimum) throw new TypeError("blueprint.engine: expected minimum semantic version");
    if (compareVersions(this.engineVersion, minimum) < 0) {
      throw new Error(
        `blueprint ${name}@${version} requires engine ${engine}, current engine ${this.engineVersion}`,
      );
    }
  }

  private inspectSource(sourcePath: string): {
    plan: BlueprintPlan;
    manifest: Manifest;
    files: Record<string, string>;
  } {
    if (/^[a-z][a-z0-9+.-]*:\/\//.test(sourcePath))
      throw new TypeError("blueprint source must be a local path");
    const source = realpathSync(resolve(sourcePath));
    const manifest = parseManifest(
      parseJson(readFileSync(join(source, manifestFileName), "utf8"), "blueprint manifest"),
    );
    this.assertCompatible(manifest.document, manifest.name, manifest.version);
    const { files, issues } = hashFiles(source, manifest.files);
    if (issues.length > 0) throw new Error(`blueprint ${issues[0]}`);
    const hash = contentHash(manifest.document, files);
    return {
      plan: {
        action: "install",
        name: manifest.name,
        version: manifest.version,
        sourcepath: source,
        installpath: join(this.installRoot, manifest.name, manifest.version, hash),
        contenthash: hash,
      },
      manifest,
      files,
    };
  }

  install(sourcePath: string, options: { dryrun: true }): BlueprintPlan;
  install(sourcePath: string, options?: InstallOptions): BlueprintRecord;
  install(sourcePath: string, options: InstallOptions = {}): BlueprintPlan | BlueprintRecord {
    const { plan, manifest, files } = this.inspectSource(sourcePath);
    if (options.dryrun) return plan;
    const existing = this.store.getBlueprint(plan.name, plan.version);
    if (existing) {
      this.assertCompatible(existing.manifest, existing.name, existing.version);
      if (existing.contenthash !== plan.contenthash) {
        throw new Error(`blueprint ${plan.name}@${plan.version} content changed`);
      }
      return existing.active
        ? existing
        : this.store.activateBlueprint(existing.name, existing.version);
    }
    if (existsSync(plan.installpath))
      throw new Error(`blueprint target ${plan.installpath} already exists`);

    const temporary = `${plan.installpath}.tmp-${randomUUID()}`;
    mkdirSync(temporary, { recursive: true });
    try {
      // stage what was hashed, as legacy did: a declared path that is no own key of `files`
      // (`__proto__`) is not copied and fails the staged check below as missing.
      for (const path of Object.keys(files)) {
        const destination = join(temporary, path);
        mkdirSync(dirname(destination), { recursive: true });
        copyFileSync(join(plan.sourcepath, path), destination);
      }
      const checked = hashFiles(temporary, manifest.files);
      if (checked.issues.length > 0) throw new Error(`blueprint ${checked.issues[0]}`);
      writeFileSync(join(temporary, manifestFileName), stableJson(manifest.document));
      mkdirSync(dirname(plan.installpath), { recursive: true });
      renameSync(temporary, plan.installpath);
      // another installer may have registered this version since the check above; the record is
      // read again under the registry write lock, and the loser removes its directory.
      let concurrent = null as BlueprintRecord | null;
      try {
        return this.store.writeBlueprint(
          {
            name: plan.name,
            version: plan.version,
            sourcepath: plan.sourcepath,
            installpath: plan.installpath,
            contenthash: plan.contenthash,
            manifest: manifest.document,
            active: true,
            config: manifest.config,
          },
          (active) => {
            concurrent = this.store.getBlueprint(plan.name, plan.version);
            if (concurrent?.contenthash === plan.contenthash) {
              throw new Error(`blueprint ${plan.name}@${plan.version} was installed concurrently`);
            }
            if (concurrent)
              throw new Error(`blueprint ${plan.name}@${plan.version} content changed`);
            let config = manifest.config;
            if (active) {
              config = mergePatch(config, active.config);
              const migration = manifest.migrations.find((entry) => entry.from === active.version);
              if (migration) config = mergePatch(config, migration.patch);
            }
            return config;
          },
        );
      } catch (error) {
        rmSync(plan.installpath, { recursive: true, force: true });
        if (concurrent?.contenthash !== plan.contenthash) throw error;
      }
      return concurrent.active
        ? concurrent
        : this.store.activateBlueprint(concurrent.name, concurrent.version);
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  }

  list(name?: string): BlueprintRecord[] {
    return this.store.listBlueprints(name);
  }

  doctor(): DoctorReport {
    const issues: string[] = [];
    const records = this.list();
    const names = new Set(records.map((record) => record.name));
    for (const name of names) {
      const active = records.filter((record) => record.name === name && record.active);
      if (active.length !== 1)
        issues.push(`blueprint ${name} has ${active.length} active versions`);
    }
    for (const record of records) {
      const identity = `${record.name}@${record.version}`;
      const manifestPath = join(record.installpath, manifestFileName);
      if (!existsSync(manifestPath)) {
        issues.push(`blueprint ${identity} manifest is missing`);
        continue;
      }
      try {
        const manifest = parseManifest(
          parseJson(readFileSync(manifestPath, "utf8"), `blueprint ${identity} manifest`),
        );
        if (manifest.name !== record.name || manifest.version !== record.version) {
          issues.push(`blueprint ${identity} manifest identity mismatch`);
        }
        const checked = hashFiles(record.installpath, manifest.files);
        for (const issue of checked.issues) issues.push(`blueprint ${identity} ${issue}`);
        if (
          checked.issues.length === 0 &&
          contentHash(manifest.document, checked.files) !== record.contenthash
        ) {
          issues.push(`blueprint ${identity} registry content hash mismatch`);
        }
      } catch (error) {
        issues.push(`blueprint ${identity} verification failed: ${errorMessage(error)}`);
      }
    }
    return { ok: issues.length === 0, issues };
  }

  rollback(name: string): BlueprintRecord {
    const records = this.list(name).sort((left, right) =>
      compareVersions(left.version, right.version),
    );
    const active = records.find((record) => record.active);
    if (!active) throw new Error(`blueprint ${name} has no active version`);
    const index = records.findIndex((record) => record.version === active.version);
    const previous = records[index - 1];
    if (!previous) throw new Error(`blueprint ${name}@${active.version} has no previous version`);
    this.assertCompatible(previous.manifest, previous.name, previous.version);
    return this.store.activateBlueprint(name, previous.version);
  }

  remove(name: string, version: string): void {
    const record = this.store.getBlueprint(name, version);
    if (!record) throw new Error(`blueprint ${name}@${version} is not installed`);

    const remaining = this.list(name)
      .filter((entry) => entry.version !== version)
      .sort((left, right) => compareVersions(left.version, right.version));
    const replacement = record.active ? remaining.at(-1) : undefined;
    if (replacement)
      this.assertCompatible(replacement.manifest, replacement.name, replacement.version);
    const tomb = `${record.installpath}.remove-${randomUUID()}`;
    if (existsSync(record.installpath)) renameSync(record.installpath, tomb);
    let deleted: boolean;
    try {
      deleted = this.store.deleteBlueprint(name, version, replacement?.version);
    } catch (error) {
      if (existsSync(tomb)) renameSync(tomb, record.installpath);
      throw error;
    }
    rmSync(tomb, { recursive: true, force: true });
    if (!deleted) throw new Error(`blueprint ${name}@${version} disappeared`);
  }

  async loadActive(): Promise<LoadedBlueprints> {
    const pinned = new Set(
      this.store
        .listRuns()
        .filter((run) => !isTerminal(run.status))
        .filter((run) => run.blueprintname !== null && run.blueprintversion !== null)
        .map((run) => `${run.blueprintname}@${run.blueprintversion}`),
    );
    const required = this.store
      .listBlueprints()
      .filter((record) => record.active || pinned.has(`${record.name}@${record.version}`));
    for (const blueprint of required) {
      this.assertCompatible(blueprint.manifest, blueprint.name, blueprint.version);
    }
    const processes: Readonly<ProcessDefinition>[] = [];
    const hooks: Readonly<HookDefinition>[] = [];
    for (const blueprint of required) {
      const manifest = objectRecord(blueprint.manifest, "blueprint.manifest");
      const profileDefaults = manifest.profile ?? emptyProfile();
      const sourceHash = verifiedSourceHash(blueprint, manifest);
      for (const entry of registryEntries(manifest, "processes")) {
        const id = stringField(entry, "id", "blueprint process");
        const value = await loadEntry(blueprint.installpath, entry);
        processes.push(processValue(value, id, blueprint, profileDefaults, sourceHash));
      }
      for (const entry of registryEntries(manifest, "hooks")) {
        const id = stringField(entry, "id", "blueprint hook");
        const value = await loadEntry(blueprint.installpath, entry);
        hooks.push(hookValue(value, id, blueprint));
      }
    }
    return {
      processes,
      hooks,
      summary: { blueprints: required.length, processes: processes.length, hooks: hooks.length },
    };
  }
}

export const createBlueprints: CreateBlueprints = (deps) => new BlueprintService(deps);
