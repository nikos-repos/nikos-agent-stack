import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, resolve as resolvePath, sep } from "node:path";
import { isRecord, isText, nonempty, parseJsonObject } from "./predicates.js";

export const LEVELS = ["off", "lo", "med", "hi"];
export const DEFAULT_LEVEL = "med";
export function configPath(env = process.env) {
  return env.OMP_GATE_CONFIG || resolvePath(homedir(), ".omp/gate-checker/config.json");
}

/** @typedef {"off" | "warn" | "block" | "auto"} Mode */
/**
 * @typedef {{ enabled: boolean, inline: boolean, completion: Mode, citation: Mode, snapshot: Mode, manifest: Mode,
 *   subagentClaim: Mode, verify: Mode, complexity: Mode, commit: Mode, runtime: Mode }} LevelPolicy
 */
/** @type {Record<string, LevelPolicy>} */
const policy_table = {
  off: {
    enabled: false,
    inline: false,
    completion: "off",
    citation: "off",
    snapshot: "off",
    manifest: "off",
    subagentClaim: "off",
    verify: "off",
    complexity: "off",
    commit: "off",
    runtime: "off",
  },
  lo: {
    enabled: true,
    inline: true,
    completion: "warn",
    citation: "warn",
    snapshot: "off",
    manifest: "off",
    subagentClaim: "warn",
    verify: "warn",
    complexity: "warn",
    commit: "off",
    runtime: "warn",
  },
  med: {
    enabled: true,
    inline: true,
    completion: "block",
    citation: "block",
    snapshot: "warn",
    manifest: "auto",
    subagentClaim: "block",
    verify: "block",
    complexity: "warn",
    commit: "off",
    runtime: "block",
  },
  hi: {
    enabled: true,
    inline: true,
    completion: "block",
    citation: "block",
    snapshot: "block",
    manifest: "block",
    subagentClaim: "block",
    verify: "block",
    complexity: "warn",
    commit: "block",
    runtime: "block",
  },
};

export function policyFor(level) {
  const selected = LEVELS.includes(level) ? level : DEFAULT_LEVEL;
  return { level: selected, ...policy_table[selected] };
}

/** @type {Record<string, "completion" | "citation" | "snapshot" | "manifest" | "subagentClaim" | "verify" | "complexity" | "commit" | "runtime">} */
export const RULE_FAMILY = {
  unfinished_code_marker: "completion",
  claimed_edit_not_in_diff: "citation",
  test_claim_unverified: "citation",
  unknown_snapshot_tag: "snapshot",
  subagent_no_changed_files_list: "manifest",
  subagent_listed_file_not_in_diff: "subagentClaim",
  subagent_claimed_edit_not_in_diff: "subagentClaim",
  subagent_test_claim_unverified: "subagentClaim",
  verify_command_failed: "verify",
  no_verify_command: "verify",
  complexity_check_failed: "complexity",
  uncommitted_changes: "commit",
  gate_state_unrecoverable: "runtime",
  repo_state_unreadable: "runtime",
  hardcoded_home_path: "completion",
};

/**
 * @cc [label:architecture] gate-config-rule-source
 * Paths are relative to this directory and name the implementation replay must
 * hash, so changing that rule invalidates its replay record.
 *
 * @type {Record<string, string>}
 */
export const RULE_SOURCE = {
  unfinished_code_marker: "predicates.js",
  claimed_edit_not_in_diff: "index.ts",
  test_claim_unverified: "index.ts",
  unknown_snapshot_tag: "index.ts",
  subagent_no_changed_files_list: "index.ts",
  subagent_listed_file_not_in_diff: "index.ts",
  subagent_claimed_edit_not_in_diff: "index.ts",
  subagent_test_claim_unverified: "index.ts",
  verify_command_failed: "index.ts",
  no_verify_command: "index.ts",
  complexity_check_failed: "index.ts",
  uncommitted_changes: "index.ts",
  gate_state_unrecoverable: "index.ts",
  repo_state_unreadable: "index.ts",
  hardcoded_home_path: "index.ts",
  raw_commit: "predicates.js",
  ncm_admit: "../../n-code-mode/ncm.ts",
};

function environmentCommand(env, key) {
  const value = String(env[key] ?? "").trim();
  return value || null;
}

function canonicalPath(path) {
  // Bun's realpathSync resolves ".." lexically before following symlinks.
  const components = (value) => value.split(sep === "\\" ? /[\\/]+/ : /\/+/).filter(Boolean);
  const root = parse(path).root;
  let current = root;
  let pending = components(path.slice(root.length));
  if (path.endsWith(sep)) pending.push(".");
  let links = 0;
  try {
    while (pending.length) {
      const part = pending.shift();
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
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return resolvePath(path);
    throw error;
  }
}

/** @typedef {import("./contract.ts").GateConfig} GateConfig */

/** @param {unknown} level @returns {level is GateConfig["level"]} */
function isLevel(level) {
  return typeof level === "string" && LEVELS.includes(level);
}

/**
 * The level and complexity command the environment selects when no config
 * file takes precedence. Verification is configured only per repository.
 * @returns {GateConfig}
 */
export function environmentConfig(env = process.env) {
  const complexityCmd = environmentCommand(env, "OMP_COMPLEXITY_CMD");
  const envLevel = String(env.OMP_GATES_LEVEL ?? "")
    .trim()
    .toLowerCase();
  if (isLevel(envLevel))
    return { level: envLevel, verify: {}, complexityCmd, source: "OMP_GATES_LEVEL" };
  return { level: DEFAULT_LEVEL, verify: {}, complexityCmd, source: "default" };
}

/**
 * An absent config file falls back to environmentConfig; unreadable or invalid content throws.
 * @returns {GateConfig}
 */
export function loadConfig(env = process.env, path = configPath(env)) {
  let source;
  try {
    source = readFileSync(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return environmentConfig(env);
    throw error;
  }
  const raw = parseJsonObject(source);
  const verify = raw?.verify;
  if (
    !raw ||
    (verify !== undefined && (!isRecord(verify) || !Object.values(verify).every(nonempty)))
  )
    throw new Error(
      `${path}: gate config must contain a JSON object with an optional verify map of non-empty strings`,
    );
  if (verify !== undefined) {
    for (const key of Object.keys(verify))
      if (!isAbsolute(key))
        throw new Error(
          `${path}: gate config must contain a JSON object with an optional verify map of non-empty strings; verify key ${JSON.stringify(key)} must be an absolute path`,
        );
  }
  const level = isLevel(raw.level) ? raw.level : DEFAULT_LEVEL;
  const complexityCmd = nonempty(raw.complexityCmd)
    ? raw.complexityCmd.trim()
    : environmentCommand(env, "OMP_COMPLEXITY_CMD");
  return { level, verify: verify ?? {}, complexityCmd, source: "config" };
}

/**
 * @cc [label:product] gate-config-verify-lookup
 * Worktrees that supply the same Git common directory use the same command.
 * A missing repository or entry has no global fallback.
 *
 * @param {GateConfig} config
 * @param {string | null} commonDir
 * @returns {string | null}
 */
export function verifyFor(config, commonDir) {
  if (commonDir === null) return null;
  const { verify } = config;
  const key = canonicalPath(commonDir);
  if (Object.hasOwn(verify, key)) return verify[key];
  for (const candidate in verify)
    if (Object.hasOwn(verify, candidate) && canonicalPath(candidate) === key)
      return verify[candidate];
  return null;
}

/**
 * @cc [label:product] gate-config-atomic-publication
 * Concurrent readers see either the previous complete config or the new one;
 * failed writes leave the previous config intact.
 *
 * @param {Pick<GateConfig, "level" | "verify" | "complexityCmd">} config
 * @returns {{ok: true} | {ok: false, error: string}}
 */
export function saveConfig({ level, verify, complexityCmd }, path = configPath()) {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true });
    const body = {
      level,
      verify,
      complexityCmd: isText(complexityCmd) && complexityCmd ? complexityCmd : undefined,
    };
    writeFileSync(temporary, `${JSON.stringify(body, null, 2)}\n`, "utf8");
    renameSync(temporary, path);
    return { ok: true };
  } catch (error) {
    rmSync(temporary, { force: true });
    return { ok: false, error: String(error) };
  }
}

/**
 * @cc [label:product] gate-config-verify-update
 * Starts from the persisted map, not a session's copy. Null clears the entry;
 * an unreadable or invalid file is not replaced.
 * An entry another process writes between this read and rename is lost:
 * simultaneous writers are last-writer-wins.
 *
 * @param {string} commonDir
 * @param {string | null} command
 * @returns {{ok: true, config: GateConfig} | {ok: false, error: string}}
 */
export function setVerifyFor(commonDir, command, env = process.env, path = configPath(env)) {
  if (!isAbsolute(commonDir)) throw new Error("verify commonDir must be an absolute path");
  const config = loadConfig(env, path);
  const key = canonicalPath(commonDir);
  const value = command === null ? null : command.trim();
  if (value === "") throw new Error("verify command must be non-empty");
  for (const candidate in config.verify)
    if (Object.hasOwn(config.verify, candidate) && canonicalPath(candidate) === key)
      delete config.verify[candidate];
  if (value !== null) config.verify[key] = value;
  const saved = saveConfig(config, path);
  if (!saved.ok) return saved;
  config.source = "config";
  return { ok: true, config };
}

function modeText(mode) {
  return mode === "block"
    ? "blocks"
    : mode === "warn"
      ? "warns"
      : mode === "auto"
        ? "warns or blocks by diff"
        : "off";
}

/** @param {string} level @param {string | null} verifyCommand @param {string | null} complexityCmd */
export function describeLevel(level, verifyCommand, complexityCmd) {
  const policy = policyFor(level);
  if (!policy.enabled)
    return [
      "gates: OFF",
      "  nothing is checked; the request journal still opens and closes each request.",
      "  re-enable with /gates enable med",
    ].join("\n");
  const lines = [
    `gates: ${level.toUpperCase()}`,
    `  stubs / TODOs in added lines    ${modeText(policy.completion)}`,
    `  claims not matching the diff    ${modeText(policy.citation)}`,
    `  subagent manifest               ${modeText(policy.manifest)}`,
    `  subagent claims vs diff         ${modeText(policy.subagentClaim)}`,
    `  snapshot tag references         ${modeText(policy.snapshot)}`,
    `  test suite must pass            ${
      verifyCommand
        ? `${modeText(policy.verify)} (${verifyCommand})`
        : policy.verify === "block"
          ? "blocks until a verify command is configured"
          : "off (no verify command set)"
    }`,
    `  complexity linter               ${complexityCmd ? `warn (${complexityCmd})` : "unmeasured (no complexity command set)"}`,
    `  work must be committed          ${modeText(policy.commit)}`,
    `  gate integrity failures         ${modeText(policy.runtime)}`,
    "  runaway protection              always on (stalemate abort + cap 3)",
  ];
  return lines.join("\n");
}
