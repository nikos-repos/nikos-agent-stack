import { randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import type { ConfigStore, CreateConfigStore, GateConfig, Level } from "./contract.ts";
import { repoIdentity } from "./git.ts";

function isLevel(value: unknown): value is Level {
  return value === "off" || value === "lo" || value === "med" || value === "hi";
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function parseConfigObject(source: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(source);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function isVerifyMap(value: unknown): value is GateConfig["verify"] {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every(nonempty)
  );
}

function canonicalPath(path: string): string {
  // Bun's realpathSync resolves ".." lexically before following symlinks.
  const components = (value: string) =>
    value.split(sep === "\\" ? /[\\/]+/ : /\/+/).filter(Boolean);
  const root = parse(path).root;
  let current = root;
  let pending = components(path.slice(root.length));
  if (path.endsWith(sep)) pending.push(".");
  let links = 0;
  try {
    for (let part = pending.shift(); part !== undefined; part = pending.shift()) {
      if (part === ".") continue;
      if (part === "..") {
        current = dirname(current);
        continue;
      }
      const next = join(current, part);
      const stat = lstatSync(next);
      if (stat.isSymbolicLink()) {
        if (++links > 40)
          throw Object.assign(new Error(`ELOOP: too many symbolic links: ${path}`), {
            code: "ELOOP",
          });
        const target = readlinkSync(next);
        const targetRoot = parse(target).root;
        if (targetRoot) current = targetRoot;
        pending = [...components(target.slice(targetRoot.length)), ...pending];
      } else {
        if (pending.length && !stat.isDirectory())
          throw Object.assign(new Error(`not a directory: ${next}`), { code: "ENOTDIR" });
        current = next;
      }
    }
    return current;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") return resolve(path);
    throw error;
  }
}

/**
 * @cc [label:product] gate-config-verify-lookup
 * Worktrees that supply the same Git common directory use the same command.
 * A missing repository or entry has no global fallback.
 */
const verifyFor: ConfigStore["verifyFor"] = ({ verify }, repoRoot) => {
  if (repoRoot === null) return { command: null, error: null };
  try {
    const { common_dir: commonDir } = repoIdentity(repoRoot);
    if (Object.hasOwn(verify, commonDir)) return { command: verify[commonDir]!, error: null };
    for (const candidate in verify)
      if (Object.hasOwn(verify, candidate) && canonicalPath(candidate) === commonDir)
        return { command: verify[candidate]!, error: null };
    return { command: null, error: null };
  } catch (error) {
    return { command: null, error: String(error) };
  }
};

export const createConfigStore: CreateConfigStore = (env) => {
  const path = env.OMP_GATE_CONFIG || resolve(homedir(), ".omp/gate-checker/config.json");
  const complexityFromEnv = () => env.OMP_COMPLEXITY_CMD?.trim() || null;

  function fallback(): GateConfig {
    const level = env.OMP_GATES_LEVEL?.trim().toLowerCase();
    return isLevel(level)
      ? { level, verify: {}, complexityCmd: complexityFromEnv(), source: "OMP_GATES_LEVEL" }
      : { level: "med", verify: {}, complexityCmd: complexityFromEnv(), source: "default" };
  }

  function read(): GateConfig {
    let source: string;
    try {
      source = readFileSync(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback();
      throw error;
    }
    const raw = parseConfigObject(source);
    const verify = raw?.verify;
    const invalid =
      "gate config must contain a JSON object with an optional verify map of non-empty strings";
    if (!raw || (verify !== undefined && !isVerifyMap(verify)))
      throw new Error(`${path}: ${invalid}`);
    if (verify !== undefined)
      for (const key in verify)
        if (Object.hasOwn(verify, key) && !isAbsolute(key))
          throw new Error(
            `${path}: ${invalid}; verify key ${JSON.stringify(key)} must be an absolute path`,
          );
    return {
      level: isLevel(raw.level) ? raw.level : "med",
      verify: verify ?? {},
      complexityCmd: nonempty(raw.complexityCmd) ? raw.complexityCmd.trim() : complexityFromEnv(),
      source: "config",
    };
  }

  /**
   * @cc [label:product] gate-config-atomic-publication
   * Concurrent readers see either the previous complete config or the new one;
   * failed writes leave the previous config intact.
   */
  const save: ConfigStore["save"] = ({ level, verify, complexityCmd }) => {
    const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
    try {
      mkdirSync(dirname(path), { recursive: true });
      const body = { level, verify, complexityCmd: complexityCmd || undefined };
      writeFileSync(temporary, `${JSON.stringify(body, null, 2)}\n`, "utf8");
      renameSync(temporary, path);
      return { ok: true };
    } catch (error) {
      rmSync(temporary, { force: true });
      return { ok: false, error: String(error) };
    }
  };

  /**
   * @cc [label:product] gate-config-verify-update
   * Starts from the persisted map, not a session's copy. Null clears the entry;
   * an unreadable or invalid file is not replaced.
   * An entry another process writes between this read and rename is lost:
   * simultaneous writers are last-writer-wins.
   */
  const setVerify: ConfigStore["setVerify"] = (repoRoot, command) => {
    const { common_dir: commonDir } = repoIdentity(repoRoot);
    const config = read();
    const value = command === null ? null : command.trim();
    if (value === "") throw new Error("verify command must be non-empty");
    for (const candidate in config.verify)
      if (Object.hasOwn(config.verify, candidate) && canonicalPath(candidate) === commonDir)
        delete config.verify[candidate];
    if (value !== null) config.verify[commonDir] = value;
    const saved = save(config);
    if (!saved.ok) return saved;
    config.source = "config";
    return { ok: true, config };
  };

  return { path, read, fallback, save, verifyFor, setVerify };
};
