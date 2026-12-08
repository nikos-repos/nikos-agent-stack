// The profile and blueprint registries: versioned profile documents and installed blueprint
// versions. Neither appends events; a write commits its rows in one transaction.
import { profileScopes } from "../contract.ts";
import type {
  BlueprintInput,
  BlueprintRecord,
  JsonValue,
  ProfileRecord,
  ProfileScope,
} from "../contract.ts";
import { assertProcessId, assertVersion, isTerminal, jsonValueOf, stableJson } from "../schema.ts";
import { now, parseBlueprint, parseProfile, sha256, StoreTables, transact } from "./schema.ts";
import type { BlueprintRow, ProfileRow } from "./schema.ts";

function assertProfileScope(scope: ProfileScope): void {
  if (!profileScopes.includes(scope))
    throw new TypeError(`profile.scope: unsupported scope ${scope}`);
}

export class StoreRegistry extends StoreTables {
  getProfile(scope: ProfileScope, projectRoot: string): ProfileRecord | null {
    assertProfileScope(scope);
    const row = this.data
      .query("select * from profiles where scope = ? and project_root = ?")
      .get(scope, projectRoot) as ProfileRow | null;
    return row ? parseProfile(row) : null;
  }

  profileHistory(scope: ProfileScope, projectRoot: string): ProfileRecord[] {
    assertProfileScope(scope);
    const rows = this.data
      .query("select * from profile_versions where scope = ? and project_root = ? order by version")
      .all(scope, projectRoot) as ProfileRow[];
    return rows.map(parseProfile);
  }

  /**
   * @cc [label:product] profile-atomic-update
   * An updater observes the latest profile under the write lock. It must be synchronous
   * and must not start another store transaction; a thrown error leaves no version behind.
   */
  writeProfile(
    scope: ProfileScope,
    projectRoot: string,
    document: JsonValue | ((current: ProfileRecord | null) => JsonValue),
  ): ProfileRecord {
    assertProfileScope(scope);
    if (scope === "user" && projectRoot !== "")
      throw new TypeError("user profile project root must be empty");
    if (scope === "project" && projectRoot.length === 0)
      throw new TypeError("project profile root is required");
    return transact(this.data, () => {
      const current = this.getProfile(scope, projectRoot);
      const value = jsonValueOf(
        typeof document === "function" ? document(current) : document,
        "profile",
      );
      const documentJson = stableJson(value);
      const sourcehash = sha256(documentJson);
      const version = (current?.version ?? 0) + 1;
      const updatedat = now();
      this.data
        .query(
          "insert into profile_versions(scope, project_root, version, document_json, source_hash, updated_at) values (?, ?, ?, ?, ?, ?)",
        )
        .run(scope, projectRoot, version, documentJson, sourcehash, updatedat);
      this.data
        .query(
          `insert into profiles(scope, project_root, version, document_json, source_hash, updated_at)
					values (?, ?, ?, ?, ?, ?)
					on conflict(scope, project_root) do update set
						version = excluded.version,
						document_json = excluded.document_json,
						source_hash = excluded.source_hash,
						updated_at = excluded.updated_at`,
        )
        .run(scope, projectRoot, version, documentJson, sourcehash, updatedat);
      const written = this.getProfile(scope, projectRoot);
      if (!written) throw new Error(`${scope} profile was not stored`);
      return written;
    });
  }

  listBlueprints(name?: string): BlueprintRecord[] {
    const rows = name
      ? (this.data
          .query("select * from blueprints where name = ? order by version")
          .all(name) as BlueprintRow[])
      : (this.data
          .query("select * from blueprints order by name, version")
          .all() as BlueprintRow[]);
    return rows.map(parseBlueprint);
  }

  getBlueprint(name: string, version: string): BlueprintRecord | null {
    const row = this.data
      .query("select * from blueprints where name = ? and version = ?")
      .get(name, version) as BlueprintRow | null;
    return row ? parseBlueprint(row) : null;
  }

  /**
   * @cc [label:product] blueprint-atomic-config
   * Config migration observes the latest active blueprint under the write lock.
   * The callback must be synchronous and must not start another store transaction.
   */
  writeBlueprint(
    input: BlueprintInput,
    updateConfig?: (active: BlueprintRecord | null) => JsonValue,
  ): BlueprintRecord {
    assertProcessId(input.name);
    assertVersion(input.version, "blueprint.version");
    const manifest = jsonValueOf(input.manifest, "blueprint.manifest");
    return transact(this.data, () => {
      const config = jsonValueOf(
        updateConfig
          ? updateConfig(this.listBlueprints(input.name).find((record) => record.active) ?? null)
          : input.config,
        "blueprint.config",
      );
      if (input.active)
        this.data.query("update blueprints set active = 0 where name = ?").run(input.name);
      this.data
        .query(
          `insert into blueprints(
					name, version, source_path, install_path, content_hash, manifest_json, active, config_json, installed_at
				) values (?, ?, ?, ?, ?, ?, ?, ?, ?)
				on conflict(name, version) do update set
					source_path = excluded.source_path,
					install_path = excluded.install_path,
					content_hash = excluded.content_hash,
					manifest_json = excluded.manifest_json,
					active = excluded.active,
					config_json = excluded.config_json,
					installed_at = excluded.installed_at`,
        )
        .run(
          input.name,
          input.version,
          input.sourcepath,
          input.installpath,
          input.contenthash,
          stableJson(manifest),
          input.active ? 1 : 0,
          stableJson(config),
          now(),
        );
      const written = this.getBlueprint(input.name, input.version);
      if (!written) throw new Error(`blueprint ${input.name}@${input.version} was not stored`);
      return written;
    });
  }

  activateBlueprint(name: string, version: string): BlueprintRecord {
    return transact(this.data, () => {
      if (!this.getBlueprint(name, version))
        throw new Error(`blueprint ${name}@${version} is not installed`);
      this.data.query("update blueprints set active = 0 where name = ?").run(name);
      this.data
        .query("update blueprints set active = 1 where name = ? and version = ?")
        .run(name, version);
      const active = this.getBlueprint(name, version);
      if (!active) throw new Error(`blueprint ${name}@${version} disappeared`);
      return active;
    });
  }

  /**
   * @cc [label:product] blueprint-delete-pin-guard
   * A blueprint pinned by a nonterminal run cannot be deleted; the pin check and
   * registry deletion share the write lock.
   */
  deleteBlueprint(name: string, version: string, replacementVersion?: string): boolean {
    return transact(this.data, () => {
      for (const run of this.listRuns()) {
        if (
          run.blueprintname === name &&
          run.blueprintversion === version &&
          !isTerminal(run.status)
        ) {
          throw new Error(`blueprint ${name}@${version} is pinned by active run ${run.id}`);
        }
      }
      if (replacementVersion && !this.getBlueprint(name, replacementVersion)) {
        throw new Error(`blueprint ${name}@${replacementVersion} is not installed`);
      }
      const result = this.data
        .query("delete from blueprints where name = ? and version = ?")
        .run(name, version);
      if (result.changes === 0) return false;
      if (replacementVersion) {
        this.data.query("update blueprints set active = 0 where name = ?").run(name);
        this.data
          .query("update blueprints set active = 1 where name = ? and version = ?")
          .run(name, replacementVersion);
      }
      return true;
    });
  }
}
