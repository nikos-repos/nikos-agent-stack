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
// ncm.ts owns contract discovery, validation, CLI output, and the tool's target rule. scan and runCli accept an optional AbortSignal; cancellation rejects rather than returning findings or a CLI status.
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
const directivePattern = new RegExp(
  `^@cc +(?:\\[(${token}:${token}(?:,${token}:${token})*)\\] +)?(${token})$`,
  "u",
);
const directiveStart = /^@cc\b/u;
const lineMarker = /^\s*(?:\/\/+!?|#+|--)\s?/u;
const blockOpener = /^\s*(\{?\/\*(?:\*+(?!\/))?!?|"""|'''|<!--)\s?/u;
const blockDecoration = /^\s*\*+(?!\/)\s?/u;
const closers: Record<string, string> = { '"""': '"""', "'''": "'''", "<!--": "-->" };
const knownLabels = { product: true, security: true, architecture: true, ceiling: true } as const;
type Label = keyof typeof knownLabels;

type command = "check" | "list" | "ledger";
const targetHelp =
  'expected a command and one or more non-empty paths: {"command":"check","paths":["src/file.ts"]}; use ["."] for the current directory.';

function isCommand(value: unknown): value is command {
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
  if (!isCommand(command) || !Array.isArray(paths) || !paths.length)
    return { ok: false, reason: targetHelp };
  for (const path of paths) {
    if (typeof path !== "string" || !path.length) return { ok: false, reason: targetHelp };
  }
  return { ok: true, command, paths };
}

export interface Contract {
  file: string;
  line: number;
  id: string;
  label: Label | null;
  prose: string[];
  trailer: string | null;
}
export interface Finding {
  file: string;
  line: number;
  message: string;
}
export interface ScanResult {
  contracts: Contract[];
  findings: Finding[];
  files: number;
}

// one entry per source line: the comment text on that line, or null when the line is code.
// CONTRACTS files are all content, so every line is text.
function commentText(source: string, everyLine: boolean): Array<string | null> {
  const out: Array<string | null> = [];
  let closer: string | null = null;
  // the output index where an open `{/*` block began, or -1. such a block is a jsx comment only when it is alone
  // in its braces: `{/* note */ limit: 1}` is code, so its lines are taken back when the closer shows it.
  let brace = -1;
  for (const raw of source.split("\n")) {
    if (everyLine) {
      out.push(raw.trim());
      continue;
    }
    let rest = raw;
    if (!closer) {
      const open = blockOpener.exec(raw);
      if (!open) {
        const line = lineMarker.exec(raw);
        out.push(line ? raw.slice(line[0].length).trim() : null);
        continue;
      }
      closer = open[1].includes("/*") ? "*/" : closers[open[1]];
      brace = open[1].startsWith("{") ? out.length : -1;
      rest = raw.slice(open[0].length);
    } else if (!rest.trimStart().startsWith(closer)) rest = rest.replace(blockDecoration, "");
    const end = rest.indexOf(closer);
    out.push((end < 0 ? rest : rest.slice(0, end)).trim());
    if (end < 0) continue;
    if (brace >= 0 && !/^\*\/\s*\}\s*$/u.test(rest.slice(end))) out.fill(null, brace);
    closer = null;
  }
  return out;
}

function parseFile(file: string, source: string): Pick<ScanResult, "contracts" | "findings"> {
  const isContracts = basename(file) === "CONTRACTS";
  const lines = commentText(source.replaceAll("\r\n", "\n"), isContracts);
  const contracts: Contract[] = [];
  const findings: Finding[] = [];
  const seen = new Map<string, number>();

  for (let i = 0; i < lines.length; i++) {
    const text = lines[i];
    if (text === null || !directiveStart.test(text)) continue;
    const line = i + 1;
    const match = directivePattern.exec(text);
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

    // prose runs until the comment ends, a blank comment line, the next directive, or a doc tag
    // (`@returns`) under the trailer. inside CONTRACTS a blank line is allowed.
    const prose: string[] = [];
    let j = i + 1;
    for (; j < lines.length; j++) {
      const next = lines[j];
      if (next === null || directiveStart.test(next) || (next === "" && !isContracts)) break;
      if (/^@[a-z]/iu.test(next) && prose[prose.length - 1]?.startsWith("until:")) break;
      prose.push(next);
    }
    while (prose.length && prose[prose.length - 1] === "") prose.pop();
    i = j - 1;

    const label =
      labels.length === 1 && Object.hasOwn(knownLabels, labels[0]) ? (labels[0] as Label) : null;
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
    if (!(trailer ? prose.slice(0, -1) : prose).some(Boolean))
      findings.push({ file, line, message: `contract ${id}: no prose body` });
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

// git's environment for every call: no tracing or pathspec overrides, and C-locale messages so a
// failure can be classified by its stderr.
function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C" };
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

/** whether a failed `git rev-parse` (exit status and C-locale stderr) means the directory is in no
 * git work tree, rather than a broken repository or a failing git. */
export function outsideWorkTree(status: number | null, stderr: string): boolean {
  return (
    status === 128 &&
    (stderr.startsWith("fatal: not a git repository (or any ") ||
      stderr.trimEnd() === "fatal: this operation must be run in a work tree")
  );
}

// a path in no git work tree, where nothing can be checked. callers tell it from other failures
// by type, not by message.
class OutsideGit extends Error {}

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
  } catch (cause) {
    signal?.throwIfAborted();
    const status = cause instanceof Error && "code" in cause ? cause.code : null;
    const stderr = cause instanceof Error && "stderr" in cause ? String(cause.stderr) : "";
    if (outsideWorkTree(typeof status === "number" ? status : null, stderr))
      throw new OutsideGit(`ncm needs a git repository; ${target} is not inside one`);
    if (!stderr.trim()) throw cause;
    throw new Error(`could not find the git repository of ${target}: ${stderr.trim()}`);
  }
  return { start, root, isDirectory };
}

// git grep's output in root, or undefined when nothing matches (exit 1 without stderr). any stderr
// is a failure. it never recurses into submodules or colors its output, whatever the config says.
async function grep(
  root: string,
  args: string[],
  signal?: AbortSignal,
): Promise<string | undefined> {
  signal?.throwIfAborted();
  try {
    const { stdout, stderr } = await exec(
      "git",
      ["grep", "--no-recurse-submodules", "--no-color", ...args],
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
    return stdout;
  } catch (cause) {
    if (
      cause instanceof Error &&
      "code" in cause &&
      cause.code === 1 &&
      "stderr" in cause &&
      !cause.stderr
    )
      return undefined;
    throw cause;
  }
}

// text files under pathspec that mention @cc: tracked plus untracked-and-not-ignored, the way a
// review sees the tree. git does the sniffing, skips binaries, and never enters a nested repository.
async function candidates(root: string, pathspec: string, signal?: AbortSignal): Promise<string[]> {
  const files = await grep(
    root,
    ["-I", "-l", "-z", "--untracked", "-e", "@cc", "--", pathspec],
    signal,
  );
  return files?.split("\0").filter(Boolean) ?? [];
}

// markdown is documentation: examples in it are not declarations.
function isMarkdown(file: string): boolean {
  const extension = extname(file).toLowerCase();
  return extension === ".md" || extension === ".markdown";
}

/** a git repository's root and whether it uses contracts. */
export interface ContractUse {
  root: string;
  uses: boolean;
}

// @cc [label:product] contract-use
// for a cwd inside git, resolves to the repository root and whether that repository uses contracts:
// it tracks a CONTRACTS file, even an empty one; or a non-markdown file that declares a contract as
// the checker parses it; or no code yet, since a repository without code has no convention of its
// own to match. code is any tracked text file with content except documentation and repository
// metadata: markdown, dotfiles and everything in dot-directories at any depth, and license files
// (LICENSE*, LICENCE*, COPYING*, NOTICE*, any case). git only narrows the candidates; parsing stops
// at the first contract, and the code check at the first match. outside git it resolves to
// undefined. it never rejects: a failure once the root is known counts as not using contracts.
export async function contractUse(cwd: string): Promise<ContractUse | undefined> {
  let root: string;
  try {
    root = (await git(["rev-parse", "--show-toplevel"], cwd)).trim();
  } catch {
    return undefined;
  }
  try {
    if (await git(["ls-files", "-z", "--", ":(glob)**/CONTRACTS"], root))
      return { root, uses: true };
    const files = await grep(root, ["-l", "-z", "-I", "-F", "-e", "@cc"]);
    for (const file of files?.split("\0") ?? []) {
      if (!file || isMarkdown(file)) continue;
      if (parseFile(file, await readFile(resolve(root, file), "utf8")).contracts.length)
        return { root, uses: true };
    }
    // -F with an empty pattern matches any line, so it finds text with content whatever
    // grep.patternType says, and skips zero-byte files.
    const code = await grep(root, [
      "-q",
      "-I",
      "-F",
      "-e",
      "",
      "--",
      ".",
      ":(exclude,glob,icase)**/*.md",
      ":(exclude,glob,icase)**/*.markdown",
      ":(exclude,glob)**/.*",
      ":(exclude,glob)**/.*/**",
      ":(exclude,glob,icase)**/LICENSE*",
      ":(exclude,glob,icase)**/LICENCE*",
      ":(exclude,glob,icase)**/COPYING*",
      ":(exclude,glob,icase)**/NOTICE*",
    ]);
    return { root, uses: code === undefined };
  } catch {
    return { root, uses: false };
  }
}

// @cc [label:product] repo-relative-paths
// every finding and contract path is relative to the repository root, whatever path was passed.
// @cc [label:product] sorted-findings
// findings are sorted by file, then line.
// @cc [label:product] scoped-duplicates
// a scan whose path holds a CONTRACTS file still checks its ids against every CONTRACTS file
// in the repository, and reports each collision on the in-scope side.

/** scan one git target; a failed scan rejects rather than looking like a clean result. */
export async function scan(target = ".", signal?: AbortSignal): Promise<ScanResult> {
  signal?.throwIfAborted();
  const { start, root } = await repository(target, signal);
  return scanPath(root, relative(root, start) || ".", signal);
}

async function scanPath(root: string, pathspec: string, signal?: AbortSignal): Promise<ScanResult> {
  const result: ScanResult = { contracts: [], findings: [], files: 0 };
  const scoped = new Map<string, Contract[]>();
  for (const file of await candidates(root, `:(literal)${pathspec}`, signal)) {
    if (isMarkdown(file)) continue;
    const parsed = parseFile(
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
  const everyFile =
    pathspec === "." || !scoped.size
      ? [...scoped.keys()]
      : await candidates(root, ":(glob)**/CONTRACTS", signal);
  const firsts = new Map<string, Contract>();
  for (const file of everyFile) {
    for (const item of scoped.get(file) ??
      parseFile(file, await readFile(resolve(root, file), { encoding: "utf8", signal }))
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
// sit in one repository, so each printed location names one file. a caller that names the
// repository root gets a failure for a path in any other repository before a file is read.
async function list(
  targets: readonly string[],
  signal?: AbortSignal,
  within?: string,
): Promise<Contract[]> {
  const byLocation = new Map<string, Contract>();
  let shared = within;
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
      for (const item of parseFile(
        relative(root, path),
        await readFile(path, { encoding: "utf8", signal }),
      ).contracts) {
        byLocation.set(`${item.file}:${item.line}`, item);
      }
    }
    if (!isDirectory && basename(start) !== "CONTRACTS") {
      if (isMarkdown(start)) continue;
      for (const item of parseFile(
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

// outsideGit marks a path in no git repository, where nothing can be checked.
type CommandFailure = {
  kind: "error";
  scope: string | undefined;
  reason: string;
  outsideGit: boolean;
};
type CommandStatus = "ok" | "findings" | "error";
export type CommandResult =
  | { kind: "check" | "ledger"; scope: string | undefined; root: string; scan: ScanResult }
  | { kind: "list"; contracts: Contract[]; pathCount: number }
  | CommandFailure;

/** Emit one result per scan target in order, or one result for a list. Scan errors take precedence
 * over check findings. a list given within, a repository root, fails for a path outside it. */
export async function runCommand(
  command: command,
  paths: readonly string[],
  emit: (result: CommandResult) => void,
  signal?: AbortSignal,
  within?: string,
): Promise<CommandStatus> {
  signal?.throwIfAborted();
  if (command === "list") {
    try {
      emit({ kind: "list", contracts: await list(paths, signal, within), pathCount: paths.length });
      return "ok";
    } catch (cause) {
      signal?.throwIfAborted();
      emit({
        kind: "error",
        scope: undefined,
        reason: cause instanceof Error ? cause.message : String(cause),
        outsideGit: cause instanceof OutsideGit,
      });
      return "error";
    }
  }

  let status: CommandStatus = "ok";
  const explicit = paths.length > 0;
  for (const target of explicit ? paths : ["."]) {
    let scope = target;
    let root: string;
    let result: ScanResult;
    try {
      const found = await repository(target, signal);
      root = found.root;
      scope = relative(root, found.start) || ".";
      result = await scanPath(root, scope, signal);
    } catch (cause) {
      signal?.throwIfAborted();
      emit({
        kind: "error",
        scope: explicit ? scope : undefined,
        reason: cause instanceof Error ? cause.message : String(cause),
        outsideGit: cause instanceof OutsideGit,
      });
      status = "error";
      continue;
    }
    if (command === "check" && result.findings.length && status === "ok") status = "findings";
    emit({ kind: command, scope: explicit ? scope : undefined, root, scan: result });
  }
  return status;
}

export function formatFinding({ file, line, message }: Finding): string {
  return `${file}:${line}: ${message}`;
}

export function formatFailure({ scope, reason }: CommandFailure): string {
  return scope === undefined ? `ncm: ${reason}` : `ncm: could not scan ${scope}: ${reason}`;
}

export function formatResult(
  result: CommandResult,
  write: (text: string) => void,
  includeSummary = true,
): void {
  if (result.kind === "error") {
    write(formatFailure(result));
    return;
  }
  if (result.kind === "list") {
    for (const item of result.contracts)
      write(
        `${item.file}:${item.line}\t${item.label ?? "-"}\t${item.id}\t${item.prose.filter(Boolean).join(" ")}`,
      );
    if (includeSummary)
      write(`ncm: ${result.contracts.length} contracts apply to ${result.pathCount} paths`);
    return;
  }

  const { scope, scan } = result;
  const prefix = includeSummary && scope !== undefined ? `${scope}: ` : "";
  if (result.kind === "ledger") {
    const files = includeSummary ? new Set<string>() : undefined;
    let ceilings = 0;
    for (const item of scan.contracts) {
      if (item.label !== "ceiling") continue;
      write(`${item.file}:${item.line}\t${item.id}\tuntil: ${item.trailer ?? "(missing)"}`);
      if (files) {
        files.add(item.file);
        ceilings++;
      }
    }
    if (files) write(`ncm: ${prefix}${ceilings} ceilings in ${files.size} files`);
  } else if (scan.findings.length) {
    let previous: string | undefined;
    let files = 0;
    for (const item of scan.findings) {
      write(formatFinding(item));
      if (includeSummary && item.file !== previous) {
        files++;
        previous = item.file;
      }
    }
    if (includeSummary) write(`ncm: ${prefix}${scan.findings.length} findings in ${files} files`);
  } else if (includeSummary) {
    let ceilings = 0;
    for (const item of scan.contracts) if (item.label === "ceiling") ceilings++;
    write(
      `ncm: clean. ${prefix}${scan.contracts.length} contracts in ${scan.files} files (${ceilings} ceilings)`,
    );
  }
}

export async function runCli(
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
  if (!isCommand(command) || (command === "list" && !paths.length)) {
    error(usage);
    return 2;
  }
  const status = await runCommand(
    command,
    paths,
    (result) => formatResult(result, result.kind === "error" ? error : write),
    signal,
  );
  return status === "error" ? 2 : status === "findings" ? 1 : 0;
}

if (import.meta.main) process.exitCode = await runCli(process.argv.slice(2));
