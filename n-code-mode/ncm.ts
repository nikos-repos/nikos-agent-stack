#!/usr/bin/env bun
// ncm: the n-code-mode contract checker and ceiling ledger.
//
// it reads @cc blocks out of comment text in any language and out of CONTRACTS files,
// then checks grammar, labels, required ceiling endings, and id uniqueness. it never
// parses a syntax tree and never judges prose; the review skill does the judging.

// @cc [label:architecture] stdlib-only
// ncm.ts has no runtime imports other than node builtins. a runtime dependency MUST NOT be added to the checker.
// deletes: an install step, a lockfile entry, and a supply-chain read for the checker.

// @cc [label:architecture] deep-module
// ncm.ts owns contract discovery, validation, CLI output, and the tool's target rule. scan and runcli accept an optional AbortSignal; cancellation rejects rather than returning findings or a CLI status.
// deletes: a module split, the imports and re-exports between the pieces, and callers or tests pinned to internals.

import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, extname, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

export const version = "0.1.0";

// the directive grammar is code-contracts' own: `@cc [key:value,...] id`, tokens without
// whitespace, commas, colons, or brackets. metadata is optional; the id is not.
const token = String.raw`[^\s,:\[\]]+`;
const directivepattern = new RegExp(
  `^@cc +(?:\\[(${token}:${token}(?:,${token}:${token})*)\\] +)?(${token})$`,
  "u",
);
const directivestart = /^@cc\b/u;
const linemarker = /^\s*(?:\/\/+|#+|--)\s?/u;
const blockopener = /^\s*(\/\*+|"""|'''|<!--)\s?/u;
const blockdecoration = /^\s*\*+(?!\/)\s?/u;
const closers: Record<string, string> = { '"""': '"""', "'''": "'''", "<!--": "-->" };
const knownlabels = { product: true, security: true, architecture: true, ceiling: true } as const;
type label = keyof typeof knownlabels;

type command = "check" | "list" | "ledger";
const targethelp =
  'expected a command and one or more non-empty paths: {"command":"check","paths":["src/file.ts"]}; use ["."] for the current directory.';

function iscommand(value: unknown): value is command {
  return value === "check" || value === "list" || value === "ledger";
}

/**
 * @cc [label:product] ncm.target
 * tool calls must name their scan scope explicitly; only the standalone CLI may default to the current directory.
 * deletes: the tool's implicit cwd scan.
 */
export function admit(
  args: unknown,
): { ok: true; command: command; paths: string[] } | { ok: false; reason: string } {
  const { command, paths } = (args ?? {}) as { command?: unknown; paths?: unknown };
  if (!iscommand(command) || !Array.isArray(paths) || !paths.length)
    return { ok: false, reason: targethelp };
  for (const path of paths) {
    if (typeof path !== "string" || !path.length) return { ok: false, reason: targethelp };
  }
  return { ok: true, command, paths };
}

export interface contract {
  file: string;
  line: number;
  id: string;
  label: label | null;
  prose: string[];
  trailer: string | null;
}
export interface finding {
  file: string;
  line: number;
  message: string;
}
export interface scanresult {
  contracts: contract[];
  findings: finding[];
  files: number;
}

// one entry per source line: the comment text on that line, or null when the line is code.
// CONTRACTS files are all content, so every line is text.
function commenttext(source: string, everyline: boolean): Array<string | null> {
  const out: Array<string | null> = [];
  let closer: string | null = null;
  for (const raw of source.split("\n")) {
    if (everyline) {
      out.push(raw.trim());
      continue;
    }
    if (closer) {
      const end = raw.indexOf(closer);
      if (end >= 0) closer = null;
      out.push((end < 0 ? raw : raw.slice(0, end)).replace(blockdecoration, "").trim());
      continue;
    }
    const open = blockopener.exec(raw);
    if (open) {
      const want = open[1].startsWith("/*") ? "*/" : closers[open[1]];
      const rest = raw.slice(open[0].length);
      const end = rest.indexOf(want);
      if (end < 0) closer = want;
      out.push((end < 0 ? rest : rest.slice(0, end)).trim());
      continue;
    }
    const line = linemarker.exec(raw);
    out.push(line ? raw.slice(line[0].length).trim() : null);
  }
  return out;
}

function parsefile(file: string, source: string): Pick<scanresult, "contracts" | "findings"> {
  const iscontracts = basename(file) === "CONTRACTS";
  const lines = commenttext(source.replaceAll("\r\n", "\n"), iscontracts);
  const contracts: contract[] = [];
  const findings: finding[] = [];
  const seen = new Map<string, number>();

  for (let i = 0; i < lines.length; i++) {
    const text = lines[i];
    if (text === null || !directivestart.test(text)) continue;
    const line = i + 1;
    const match = directivepattern.exec(text);
    if (!match) {
      findings.push({ file, line, message: "invalid @cc directive" });
      continue;
    }
    const [, metadata = "", id] = match;
    const labels = metadata
      .split(",")
      .filter(Boolean)
      .map((attribute) => attribute.split(":"))
      .filter(([key]) => key === "label")
      .map(([, value]) => value);

    // prose runs until the comment ends, a blank comment line, or the next directive.
    // inside CONTRACTS a blank line is allowed; only the next directive or the end stops it.
    const prose: string[] = [];
    let j = i + 1;
    for (; j < lines.length; j++) {
      const next = lines[j];
      if (next === null || directivestart.test(next) || (next === "" && !iscontracts)) break;
      prose.push(next);
    }
    while (prose.length && prose[prose.length - 1] === "") prose.pop();
    i = j - 1;

    const label =
      labels.length === 1 && Object.hasOwn(knownlabels, labels[0]) ? (labels[0] as label) : null;
    const want = label === "ceiling" ? "until:" : null;
    const last = prose[prose.length - 1] ?? "";
    const trailer = want && last.startsWith(want) ? last.slice(want.length).trim() || null : null;
    contracts.push({ file, line, id, label, prose, trailer });

    if (!label)
      findings.push({
        file,
        line,
        message: `contract ${id}: label must be product, security, architecture, or ceiling`,
      });
    if (!prose.length) findings.push({ file, line, message: `contract ${id}: no prose body` });
    else if (want && !trailer)
      findings.push({
        file,
        line,
        message: `${label} ${id}: needs a ${want} trailer as its last line`,
      });
    const first = seen.get(id);
    if (first === undefined) seen.set(id, line);
    else findings.push({ file, line, message: `duplicate id ${id} (first at line ${first})` });
  }
  return { contracts, findings };
}

const exec = promisify(execFile);

function gitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      key.startsWith("GIT_TRACE") ||
      [
        "GIT_LITERAL_PATHSPECS",
        "GIT_GLOB_PATHSPECS",
        "GIT_NOGLOB_PATHSPECS",
        "GIT_ICASE_PATHSPECS",
      ].includes(key)
    )
      delete env[key];
  }
  return env;
}

async function git(args: string[], cwd: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const { stdout } = await exec("git", args, {
    cwd,
    env: gitEnv(),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    signal,
    timeout: 10_000,
  });
  return stdout;
}

async function repository(
  target: string,
  signal?: AbortSignal,
): Promise<{ start: string; root: string; isDirectory: boolean }> {
  const start = resolve(target);
  if (!existsSync(start)) throw new Error(`no such path: ${target}`);
  const isDirectory = statSync(start).isDirectory();
  const cwd = isDirectory ? start : dirname(start);
  let root: string;
  try {
    root = (await git(["rev-parse", "--show-toplevel"], cwd, signal)).trim();
  } catch {
    signal?.throwIfAborted();
    throw new Error(`ncm needs a git repository; ${target} is not inside one`);
  }
  return { start, root, isDirectory };
}

// text files under pathspec that mention @cc: tracked plus untracked-and-not-ignored, the way a
// review sees the tree. git does the sniffing, skips binaries, and never enters a nested repository.
async function candidates(root: string, pathspec: string, signal?: AbortSignal): Promise<string[]> {
  signal?.throwIfAborted();
  try {
    const { stdout, stderr } = await exec(
      "git",
      ["grep", "-I", "-l", "-z", "--untracked", "-e", "@cc", "--", pathspec],
      {
        cwd: root,
        env: gitEnv(),
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        signal,
        timeout: 10_000,
      },
    );
    if (stderr) throw new Error(stderr.trim());
    return stdout.split("\0").filter(Boolean);
  } catch (cause) {
    if (
      cause instanceof Error &&
      "code" in cause &&
      cause.code === 1 &&
      "stderr" in cause &&
      !cause.stderr
    )
      return [];
    throw cause;
  }
}

// markdown is documentation: examples in it are not declarations.
// @cc [label:product] repo-relative-paths
// every finding and contract path is relative to the repository root, whatever path was passed.
// @cc [label:product] sorted-findings
// findings are sorted by file, then line.
// @cc [label:product] scoped-duplicates
// a scan whose path holds a CONTRACTS file still checks its ids against every CONTRACTS file
// in the repository, and reports each collision on the in-scope side.

/** scan one git target; a failed scan rejects rather than looking like a clean result. */
export async function scan(target = ".", signal?: AbortSignal): Promise<scanresult> {
  signal?.throwIfAborted();
  const { start, root } = await repository(target, signal);
  return scanpath(root, relative(root, start) || ".", signal);
}

async function scanpath(root: string, pathspec: string, signal?: AbortSignal): Promise<scanresult> {
  const result: scanresult = { contracts: [], findings: [], files: 0 };
  const scoped = new Map<string, contract[]>();
  for (const file of await candidates(root, `:(literal)${pathspec}`, signal)) {
    const extension = extname(file).toLowerCase();
    if (extension === ".md" || extension === ".markdown") continue;
    const parsed = parsefile(
      file,
      await readFile(resolve(root, file), { encoding: "utf8", signal }),
    );
    if (!parsed.contracts.length && !parsed.findings.length) continue;
    result.files += 1;
    result.contracts.push(...parsed.contracts);
    result.findings.push(...parsed.findings);
    if (basename(file) === "CONTRACTS") scoped.set(file, parsed.contracts);
  }

  // CONTRACTS ids are citable across the repository, so they are unique across every CONTRACTS file,
  // in scope or not. a scope holding a CONTRACTS file walks the tree again to find the others, and
  // each duplicate is reported on its in-scope side.
  const everyfile =
    pathspec === "." || !scoped.size
      ? [...scoped.keys()]
      : await candidates(root, ":(glob)**/CONTRACTS", signal);
  const firsts = new Map<string, contract>();
  for (const file of everyfile) {
    for (const item of scoped.get(file) ??
      parsefile(file, await readFile(resolve(root, file), { encoding: "utf8", signal }))
        .contracts) {
      const first = firsts.get(item.id);
      if (!first) firsts.set(item.id, item);
      else if (first.file !== item.file && (scoped.has(first.file) || scoped.has(item.file))) {
        const [at, other] = scoped.has(item.file) ? [item, first] : [first, item];
        result.findings.push({
          file: at.file,
          line: at.line,
          message: `duplicate id ${item.id} across CONTRACTS files (also at ${other.file}:${other.line})`,
        });
      }
    }
  }
  result.findings.sort((a, b) => (a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1));
  return result;
}

// @cc [label:product] list-scope
// for a file, list every CONTRACTS file from the repository root through its directory,
// then its own blocks (except markdown); a CONTRACTS path counts once. for a directory,
// list only CONTRACTS files through that directory. do not follow calls. every path must
// sit in one repository, so each printed location names one file.
async function list(targets: readonly string[], signal?: AbortSignal): Promise<contract[]> {
  const byLocation = new Map<string, contract>();
  let shared: string | undefined;
  for (const target of targets) {
    const { start, root, isDirectory } = await repository(target, signal);
    shared ??= root;
    if (root !== shared)
      throw new Error(`list paths must share one repository; ${target} is outside ${shared}`);
    const relativeDirectory = relative(root, isDirectory ? start : dirname(start));
    const parts = relativeDirectory ? relativeDirectory.split(sep) : [];
    let directory = root;
    for (let i = 0; i <= parts.length; i++) {
      if (i) directory = resolve(directory, parts[i - 1]);
      const path = resolve(directory, "CONTRACTS");
      if (!existsSync(path)) continue;
      for (const item of parsefile(
        relative(root, path),
        await readFile(path, { encoding: "utf8", signal }),
      ).contracts) {
        byLocation.set(`${item.file}:${item.line}`, item);
      }
    }
    if (!isDirectory && basename(start) !== "CONTRACTS") {
      const extension = extname(start).toLowerCase();
      if (extension === ".md" || extension === ".markdown") continue;
      for (const item of parsefile(
        relative(root, start),
        await readFile(start, { encoding: "utf8", signal }),
      ).contracts) {
        byLocation.set(`${item.file}:${item.line}`, item);
      }
    }
  }
  return [...byLocation.values()].sort((a, b) =>
    a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1,
  );
}

const usage = `ncm commands:
  check [path...]   validate every @cc block under each path (default: the current directory)
  list <path>...    list contracts governing each path (one or more paths required)
  ledger [path...]  list every ceiling under each path with its until: condition

paths print relative to the repository root.
exit codes: 0 clean, 1 findings, 2 usage or environment error
global flags: --help --version`;

/** check and ledger visit explicit targets in order; scan errors take precedence over check findings. */
export async function runcli(
  args: readonly string[],
  write: (text: string) => void = console.log,
  error: (text: string) => void = console.error,
  signal?: AbortSignal,
): Promise<number> {
  signal?.throwIfAborted();
  if (args.includes("--help")) {
    write(usage);
    return 0;
  }
  if (args.includes("--version")) {
    write(`ncm ${version}`);
    return 0;
  }
  const [command, ...paths] = args;
  if (!iscommand(command) || (command === "list" && !paths.length)) {
    error(usage);
    return 2;
  }
  if (command === "list") {
    try {
      const contracts = await list(paths, signal);
      for (const item of contracts)
        write(
          `${item.file}:${item.line}\t${item.label ?? "-"}\t${item.id}\t${item.prose.filter(Boolean).join(" ")}`,
        );
      write(`ncm: ${contracts.length} contracts apply to ${paths.length} paths`);
      return 0;
    } catch (cause) {
      signal?.throwIfAborted();
      error(`ncm: ${cause instanceof Error ? cause.message : String(cause)}`);
      return 2;
    }
  }

  let status = 0;
  const explicit = paths.length > 0;
  for (const target of explicit ? paths : ["."]) {
    let scope = target;
    let result: scanresult;
    try {
      const { start, root } = await repository(target, signal);
      scope = relative(root, start) || ".";
      result = await scanpath(root, scope, signal);
    } catch (cause) {
      signal?.throwIfAborted();
      const message = cause instanceof Error ? cause.message : String(cause);
      error(explicit ? `ncm: could not scan ${scope}: ${message}` : `ncm: ${message}`);
      status = 2;
      continue;
    }
    const prefix = explicit ? `${scope}: ` : "";
    if (command === "ledger") {
      const files = new Set<string>();
      let ceilings = 0;
      for (const item of result.contracts) {
        if (item.label !== "ceiling") continue;
        write(`${item.file}:${item.line}\t${item.id}\tuntil: ${item.trailer ?? "(missing)"}`);
        files.add(item.file);
        ceilings++;
      }
      write(`ncm: ${prefix}${ceilings} ceilings in ${files.size} files`);
    } else if (result.findings.length) {
      let previous: string | undefined;
      let files = 0;
      for (const item of result.findings) {
        write(`${item.file}:${item.line}: ${item.message}`);
        if (item.file !== previous) {
          files++;
          previous = item.file;
        }
      }
      write(`ncm: ${prefix}${result.findings.length} findings in ${files} files`);
      if (status === 0) status = 1;
    } else {
      let ceilings = 0;
      for (const item of result.contracts) if (item.label === "ceiling") ceilings++;
      write(
        `ncm: clean. ${prefix}${result.contracts.length} contracts in ${result.files} files (${ceilings} ceilings)`,
      );
    }
  }
  return status;
}

if (import.meta.main) process.exitCode = await runcli(process.argv.slice(2));
