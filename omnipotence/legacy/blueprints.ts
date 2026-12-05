import packagejson from "../../package.json" with { type: "json" };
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
import {
  assertprocessid,
  assertversion,
  compareversions,
  errormessage,
  objectrecord,
  parsejson,
  stablejson,
  stringfield,
} from "./contracts.ts";
import type { jsonvalue } from "./contracts.ts";
import { mergepatch } from "./profiles.ts";
import { orchestrationstore } from "./store.ts";
import type { blueprintrecord, doctorreport } from "./store.ts";

export interface blueprintplan {
  action: "install";
  name: string;
  version: string;
  sourcepath: string;
  installpath: string;
  contenthash: string;
}

export interface installoptions {
  dryrun?: boolean;
}

interface inspectedblueprint extends blueprintplan {
  manifest: Record<string, jsonvalue>;
  files: Record<string, string>;
  config: jsonvalue;
}

const manifestfilename = "omnipotence.blueprint.json";
const manifestfields: Record<string, true> = {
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
const engineversion = packagejson.version;

export function assertenginecompatibility(
  manifestvalue: jsonvalue,
  name: string,
  version: string,
): void {
  const manifest = objectrecord(manifestvalue, "blueprint.manifest");
  const engine = stringfield(manifest, "engine", "blueprint");
  const minimum = /^>=(\d+\.\d+\.\d+)$/.exec(engine)?.[1];
  if (!minimum) throw new TypeError("blueprint.engine: expected minimum semantic version");
  if (compareversions(engineversion, minimum) < 0) {
    throw new Error(
      `blueprint ${name}@${version} requires engine ${engine}, current engine ${engineversion}`,
    );
  }
}

function escapesroot(root: string, path: string): boolean {
  const offset = relative(root, path);
  return offset === ".." || offset.startsWith(`..${sep}`) || isAbsolute(offset);
}

export function hashcontent(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

// the one check every declared blueprint file passes at install, doctor, and load: inside the
// package root even after symlinks resolve, a regular file, and matching its sha-256.
export function hashfiles(
  root: string,
  declared: Record<string, jsonvalue>,
): { files: Record<string, string>; issues: string[] } {
  const files: Record<string, string> = {};
  const issues: string[] = [];
  for (const [path, expected] of Object.entries(declared)) {
    const absolute = resolve(root, path);
    if (isAbsolute(path) || escapesroot(root, absolute)) {
      issues.push(`file ${path} escapes package root`);
      continue;
    }
    if (!existsSync(absolute)) {
      issues.push(`file ${path} is missing`);
      continue;
    }
    const real = realpathSync(absolute);
    if (escapesroot(root, real)) {
      issues.push(`file ${path} escapes package root`);
      continue;
    }
    if (!statSync(real).isFile()) {
      issues.push(`file ${path} is not a regular file`);
      continue;
    }
    const actual = hashcontent(readFileSync(real));
    if (actual !== expected) {
      issues.push(`file ${path} hash mismatch`);
      continue;
    }
    files[path] = actual;
  }
  return { files, issues };
}

function validatemanifest(value: jsonvalue): Record<string, jsonvalue> {
  const manifest = objectrecord(value, "blueprint");
  for (const key of Object.keys(manifest)) {
    if (!Object.hasOwn(manifestfields, key)) throw new TypeError(`blueprint.${key}: unknown field`);
  }
  if (manifest.schema !== 1) throw new TypeError("blueprint.schema: expected 1");
  const name = stringfield(manifest, "name", "blueprint");
  try {
    assertprocessid(name);
  } catch {
    throw new TypeError("blueprint.name: expected lowercase identifier");
  }
  assertversion(stringfield(manifest, "version", "blueprint"), "blueprint.version");
  const engine = stringfield(manifest, "engine", "blueprint");
  if (!/^>=\d+\.\d+\.\d+$/.test(engine))
    throw new TypeError("blueprint.engine: expected minimum semantic version");

  for (const group of ["processes", "hooks"] as const) {
    const entries = manifest[group];
    if (!Array.isArray(entries)) throw new TypeError(`blueprint.${group}: expected array`);
    const ids = new Set<string>();
    for (let index = 0; index < entries.length; index += 1) {
      const entry = objectrecord(entries[index]!, `blueprint.${group}[${index}]`);
      for (const key of Object.keys(entry)) {
        if (key !== "id" && key !== "entry" && key !== "export") {
          throw new TypeError(`blueprint.${group}[${index}].${key}: unknown field`);
        }
      }
      const id = stringfield(entry, "id", `blueprint.${group}[${index}]`);
      assertprocessid(id);
      if (ids.has(id)) throw new TypeError(`blueprint.${group} duplicate id ${id}`);
      ids.add(id);
      stringfield(entry, "entry", `blueprint.${group}[${index}]`);
      if (entry.export !== undefined && typeof entry.export !== "string") {
        throw new TypeError(`blueprint.${group}[${index}].export: expected string`);
      }
    }
  }

  const files = objectrecord(manifest.files, "blueprint.files");
  for (const [path, expected] of Object.entries(files)) {
    if (typeof expected !== "string" || !/^[a-f0-9]{64}$/.test(expected)) {
      throw new TypeError(`blueprint.files ${path}: expected sha256`);
    }
  }
  for (const group of ["processes", "hooks"] as const) {
    for (const entryvalue of manifest[group] as jsonvalue[]) {
      const entry = objectrecord(entryvalue, `blueprint.${group}`);
      const path = stringfield(entry, "entry", `blueprint.${group}`);
      if (!Object.hasOwn(files, path))
        throw new TypeError(`blueprint.${group} entry ${path} is not declared in files`);
    }
  }
  const config = manifest.config ?? {};
  objectrecord(config, "blueprint.config");
  if (manifest.profile !== undefined) objectrecord(manifest.profile, "blueprint.profile");
  if (!Array.isArray(manifest.migrations))
    throw new TypeError("blueprint.migrations: expected array");
  for (let index = 0; index < manifest.migrations.length; index += 1) {
    const migration = objectrecord(manifest.migrations[index]!, `blueprint.migrations[${index}]`);
    for (const key of Object.keys(migration)) {
      if (key !== "from" && key !== "patch") {
        throw new TypeError(`blueprint.migrations[${index}].${key}: unknown field`);
      }
    }
    assertversion(
      stringfield(migration, "from", `blueprint.migrations[${index}]`),
      "blueprint.migration.from",
    );
    objectrecord(migration.patch, `blueprint.migrations[${index}].patch`);
  }
  return manifest;
}

function migrationpatch(manifest: Record<string, jsonvalue>, from: string): jsonvalue | null {
  const migrations = manifest.migrations;
  if (!Array.isArray(migrations)) return null;
  for (const value of migrations) {
    const migration = objectrecord(value, "blueprint.migration");
    if (migration.from === from) return migration.patch ?? {};
  }
  return null;
}

export class blueprintservice {
  private readonly store: orchestrationstore;
  private readonly installroot: string;

  constructor(store: orchestrationstore, installroot: string) {
    this.store = store;
    this.installroot = resolve(installroot);
  }

  private inspectsource(sourcepath: string): inspectedblueprint {
    if (/^[a-z][a-z0-9+.-]*:\/\//.test(sourcepath))
      throw new TypeError("blueprint source must be a local path");
    const source = realpathSync(resolve(sourcepath));
    const manifestpath = join(source, manifestfilename);
    const manifest = validatemanifest(
      parsejson(readFileSync(manifestpath, "utf8"), "blueprint manifest"),
    );
    const name = stringfield(manifest, "name", "blueprint");
    const version = stringfield(manifest, "version", "blueprint");
    assertenginecompatibility(manifest, name, version);
    const { files, issues } = hashfiles(source, objectrecord(manifest.files, "blueprint.files"));
    if (issues.length > 0) throw new Error(`blueprint ${issues[0]}`);
    const contenthash = hashcontent(stablejson({ manifest, files }));
    const installpath = join(this.installroot, name, version, contenthash);
    return {
      action: "install",
      name,
      version,
      sourcepath: source,
      installpath,
      contenthash,
      manifest,
      files,
      config: manifest.config ?? {},
    };
  }

  install(sourcepath: string, options: { dryrun: true }): blueprintplan;
  install(sourcepath: string, options?: installoptions): blueprintrecord;
  install(sourcepath: string, options: installoptions = {}): blueprintplan | blueprintrecord {
    const inspected = this.inspectsource(sourcepath);
    if (options.dryrun) {
      const { manifest: _manifest, files: _files, config: _config, ...plan } = inspected;
      return plan;
    }
    const existing = this.store.getblueprint(inspected.name, inspected.version);
    if (existing) {
      assertenginecompatibility(existing.manifest, existing.name, existing.version);
      if (existing.contenthash !== inspected.contenthash) {
        throw new Error(`blueprint ${inspected.name}@${inspected.version} content changed`);
      }
      return existing.active
        ? existing
        : this.store.activateblueprint(existing.name, existing.version);
    }
    if (existsSync(inspected.installpath))
      throw new Error(`blueprint target ${inspected.installpath} already exists`);

    const temporary = `${inspected.installpath}.tmp-${randomUUID()}`;
    mkdirSync(temporary, { recursive: true });
    try {
      for (const path of Object.keys(inspected.files)) {
        const destination = join(temporary, path);
        mkdirSync(dirname(destination), { recursive: true });
        copyFileSync(join(inspected.sourcepath, path), destination);
      }
      const checked = hashfiles(
        temporary,
        objectrecord(inspected.manifest.files, "blueprint.files"),
      );
      if (checked.issues.length > 0) throw new Error(`blueprint ${checked.issues[0]}`);
      writeFileSync(join(temporary, manifestfilename), stablejson(inspected.manifest));
      mkdirSync(dirname(inspected.installpath), { recursive: true });
      renameSync(temporary, inspected.installpath);
      // another installer may have registered this version since the check above; the record is
      // read again under the registry write lock, and the loser removes its directory.
      let concurrent = null as blueprintrecord | null;
      try {
        return this.store.writeblueprint(
          {
            name: inspected.name,
            version: inspected.version,
            sourcepath: inspected.sourcepath,
            installpath: inspected.installpath,
            contenthash: inspected.contenthash,
            manifest: inspected.manifest,
            active: true,
            config: inspected.config,
          },
          (active) => {
            concurrent = this.store.getblueprint(inspected.name, inspected.version);
            if (concurrent?.contenthash === inspected.contenthash) {
              throw new Error(
                `blueprint ${inspected.name}@${inspected.version} was installed concurrently`,
              );
            }
            if (concurrent)
              throw new Error(`blueprint ${inspected.name}@${inspected.version} content changed`);
            let config = inspected.config;
            if (active) {
              config = mergepatch(config, active.config);
              const patch = migrationpatch(inspected.manifest, active.version);
              if (patch !== null) config = mergepatch(config, patch);
            }
            return config;
          },
        );
      } catch (error) {
        rmSync(inspected.installpath, { recursive: true, force: true });
        if (concurrent?.contenthash !== inspected.contenthash) throw error;
      }
      return concurrent.active
        ? concurrent
        : this.store.activateblueprint(concurrent.name, concurrent.version);
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  }

  list(name?: string): blueprintrecord[] {
    return this.store.listblueprints(name);
  }

  active(name: string): blueprintrecord | null {
    return this.list(name).find((record) => record.active) ?? null;
  }
  doctor(): doctorreport {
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
      const manifestpath = join(record.installpath, manifestfilename);
      if (!existsSync(manifestpath)) {
        issues.push(`blueprint ${identity} manifest is missing`);
        continue;
      }
      try {
        const manifest = validatemanifest(
          parsejson(readFileSync(manifestpath, "utf8"), `blueprint ${identity} manifest`),
        );
        if (
          stringfield(manifest, "name", "blueprint") !== record.name ||
          stringfield(manifest, "version", "blueprint") !== record.version
        ) {
          issues.push(`blueprint ${identity} manifest identity mismatch`);
        }
        const checked = hashfiles(
          record.installpath,
          objectrecord(manifest.files, "blueprint.files"),
        );
        for (const issue of checked.issues) issues.push(`blueprint ${identity} ${issue}`);
        const contenthash = hashcontent(stablejson({ manifest, files: checked.files }));
        if (checked.issues.length === 0 && contenthash !== record.contenthash) {
          issues.push(`blueprint ${identity} registry content hash mismatch`);
        }
      } catch (error) {
        const message = errormessage(error);
        issues.push(`blueprint ${identity} verification failed: ${message}`);
      }
    }
    return { ok: issues.length === 0, issues };
  }

  rollback(name: string): blueprintrecord {
    const records = this.list(name).sort((left, right) =>
      compareversions(left.version, right.version),
    );
    const active = records.find((record) => record.active);
    if (!active) throw new Error(`blueprint ${name} has no active version`);
    const index = records.findIndex((record) => record.version === active.version);
    const previous = records[index - 1];
    if (!previous) throw new Error(`blueprint ${name}@${active.version} has no previous version`);
    assertenginecompatibility(previous.manifest, previous.name, previous.version);
    return this.store.activateblueprint(name, previous.version);
  }

  remove(name: string, version: string): void {
    const record = this.store.getblueprint(name, version);
    if (!record) throw new Error(`blueprint ${name}@${version} is not installed`);

    const remaining = this.list(name)
      .filter((entry) => entry.version !== version)
      .sort((left, right) => compareversions(left.version, right.version));
    const replacement = record.active ? remaining.at(-1) : undefined;
    if (replacement)
      assertenginecompatibility(replacement.manifest, replacement.name, replacement.version);
    const tomb = `${record.installpath}.remove-${randomUUID()}`;
    if (existsSync(record.installpath)) renameSync(record.installpath, tomb);
    let deleted: boolean;
    try {
      deleted = this.store.deleteblueprint(name, version, replacement?.version);
    } catch (error) {
      if (existsSync(tomb)) renameSync(tomb, record.installpath);
      throw error;
    }
    rmSync(tomb, { recursive: true, force: true });
    if (!deleted) throw new Error(`blueprint ${name}@${version} disappeared`);
  }
}
