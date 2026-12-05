import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve as resolvePath, sep } from "node:path";

export const isText = (value) => Object.prototype.toString.call(value) === "[object String]";
export const isRecord = (value) =>
  value !== null && Object.prototype.toString.call(value) === "[object Object]";
export const nonempty = (value) => isText(value) && value.trim().length > 0;
export const shellQuote = (value) => `'${String(value).replace(/'/g, "'\\''")}'`;
export function parseJsonObject(source) {
  try {
    const value = JSON.parse(source);
    return isRecord(value) ? value : null;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

export const DEFAULT_FORBIDDEN_MARKERS = [
  "to" + "do: implement",
  "fix" + "me:",
  "not " + "implemented",
  "not yet " + "implemented",
  "/" + "/ stub",
  "# " + "stub",
  "/" + "* stub",
  "def " + "stub(",
  "pass " + "# ",
  "unimplemented!" + "()",
  "notimplemented" + "error",
  "raise notimplemented" + "error",
  "/" + "/ placeholder",
  "/" + "* placeholder",
  "# " + "placeholder",
  "/" + "/ noop",
  "# " + "noop",
  "coming " + "soon",
];

export const CODE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".rs",
  ".go",
  ".java",
  ".rb",
  ".sh",
  ".c",
  ".h",
  ".cpp",
  ".cs",
  ".swift",
  ".kt",
]);
export function homePathConditions() {
  const root = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".omp", "agent");
  const path = join(root, "rules", "no-absolute-home-path.md");
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR")
      throw new Error(`${path}: home-path rule file is missing`);
    throw error;
  }
  const frontMatter = raw.match(/^---[ \t]*\r?\n((?:[^\n]*\n)*?)---[ \t]*(?:\r?\n|$)/);
  if (!frontMatter) throw new Error(`${path}: missing YAML front matter`);
  let rule;
  try {
    rule = Bun.YAML.parse(frontMatter[1]);
  } catch (error) {
    throw new Error(`${path}: cannot parse YAML front matter: ${String(error)}`);
  }
  const patterns = isRecord(rule) ? rule.condition : undefined;
  if (!Array.isArray(patterns)) throw new Error(`${path}: missing a YAML condition list`);
  if (!patterns.length) throw new Error(`${path}: condition list is empty`);
  return patterns.map((pattern, index) => {
    if (!nonempty(pattern))
      throw new Error(`${path}: condition ${index + 1} must be a nonempty string`);
    try {
      return new RegExp(pattern);
    } catch (error) {
      throw new Error(
        `${path}: invalid regular expression in condition ${index + 1}: ${String(error)}`,
      );
    }
  });
}

export function loadForbiddenMarkers(dir, explicitPath = null) {
  const markerPath =
    isText(explicitPath) && explicitPath.trim()
      ? resolvePath(explicitPath)
      : resolvePath(dir, ".omp/gates-markers.txt");
  let source;
  try {
    source = readFileSync(markerPath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return DEFAULT_FORBIDDEN_MARKERS;
    throw error;
  }
  const extra = source
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
  return DEFAULT_FORBIDDEN_MARKERS.concat(extra);
}

/**
 * @param {string} diff
 * @param {Map<string, Array<{ line: number, text: string }>>} out
 * @param {string | null} [fallbackPath]
 */
export function parseDiffAdditions(diff, out, fallbackPath = null) {
  let file = fallbackPath;
  if (file && !out.has(file)) out.set(file, []);
  let newLine = 0;
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("+++ ")) {
      const path = raw.slice(4).trim();
      file = path === "/dev/null" ? null : path.replace(/^b\//, "");
      if (file && !out.has(file)) out.set(file, []);
      continue;
    }
    if (raw.startsWith("@@")) {
      const match = raw.match(/@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (match) newLine = Number(match[1]);
      continue;
    }
    if (!file) continue;
    if (raw.startsWith("+")) {
      out.get(file).push({ line: newLine++, text: raw.slice(1) });
    } else if (raw.startsWith(" ")) newLine++;
  }
}

export function contentToAdded(path, content) {
  const out = new Map();
  out.set(
    path,
    content.split("\n").map((text, line) => ({ line: line + 1, text })),
  );
  return out;
}

export function diffByLineSet(path, before, after) {
  const remaining = new Map();
  for (const line of before.split("\n")) remaining.set(line, (remaining.get(line) || 0) + 1);
  const added = [];
  const lines = after.split("\n");
  for (let line = 0; line < lines.length; line++) {
    const count = remaining.get(lines[line]) || 0;
    if (count) remaining.set(lines[line], count - 1);
    else added.push({ line: line + 1, text: lines[line] });
  }
  const out = new Map();
  if (added.length) out.set(path, added);
  return out;
}

/** @returns {Array<{ rule: "unfinished_code_marker", detail: string }>} */
export function checkAddedLines(added, markers) {
  const failures = [];
  const lowered = markers.map((marker) => [marker, marker.toLowerCase()]);
  for (const [path, lines] of added) {
    const dot = path.lastIndexOf(".");
    if (dot < 0 || !CODE_EXTENSIONS.has(path.slice(dot).toLowerCase())) continue;
    for (const entry of lines) {
      const text = entry.text.toLowerCase();
      for (const [marker, needle] of lowered) {
        if (text.includes(needle))
          failures.push({
            rule: "unfinished_code_marker",
            detail: `\`${path}\` line ${entry.line}: this turn added a forbidden marker "${marker}" — implement it or remove it.`,
          });
      }
    }
  }
  return failures;
}

export const normalizePath = (path) => path.replace(/^\.\//, "");
export function isInside(root, path) {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}
export function makeClaimMatcher(changedFiles, repoRoot, cwd) {
  const normalized = new Set([...changedFiles].map(normalizePath));
  if (!repoRoot) return (claim) => normalized.has(normalizePath(claim));
  const absolute = new Set(
    [...changedFiles].map((file) => resolvePath(repoRoot, normalizePath(file))),
  );
  return (claim) => {
    const path = normalizePath(claim);
    return (
      normalized.has(path) ||
      (isAbsolute(path)
        ? absolute.has(path)
        : absolute.has(resolvePath(cwd, path)) || absolute.has(resolvePath(repoRoot, path)))
    );
  };
}

export const MANIFEST_OPEN = "<changed-files>";
export const MANIFEST_CLOSE = "</changed-files>";
export const MANIFEST_JSON_KEYS = ["changed", "changedFiles", "changed_files", "manifest"];

function manifestLines(raw) {
  return raw
    .replace(/\\r\\n|\\n/g, "\n")
    .split("\n")
    .map((line) =>
      line
        .trim()
        .replace(/^[-*]\s*/, "")
        .replace(/^`|`$/g, "")
        .trim(),
    )
    .filter((line) => line && line.toLowerCase() !== "none");
}

function manifestFromLiteral(text) {
  const open = text.lastIndexOf(MANIFEST_OPEN);
  if (open < 0) return null;
  const close = text.indexOf(MANIFEST_CLOSE, open);
  return close < 0 ? null : manifestLines(text.slice(open + MANIFEST_OPEN.length, close));
}

function looksLikePath(path) {
  return !/\s/.test(path) && (path.includes("/") || /\.[A-Za-z0-9]{1,8}$/.test(path));
}

function manifestValue(value) {
  if (value === null) return [];
  if (Array.isArray(value))
    return value
      .filter(isText)
      .map((item) => item.trim())
      .filter(Boolean);
  if (!isText(value)) return null;
  const literal = manifestFromLiteral(value);
  if (literal !== null) return literal;
  const lines = manifestLines(value);
  return lines.length && lines.every(looksLikePath) ? lines : null;
}

function manifestFromJson(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    const open = text.indexOf("{");
    const close = text.lastIndexOf("}");
    if (open < 0 || close <= open) return null;
    try {
      parsed = JSON.parse(text.slice(open, close + 1));
    } catch {
      return null;
    }
  }
  let found = null;
  const walk = (node, depth) => {
    if (found !== null || depth > 8 || node === null) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    if (!isRecord(node)) return;
    for (const [key, value] of Object.entries(node)) {
      if (MANIFEST_JSON_KEYS.includes(key)) {
        found = manifestValue(value);
        if (found !== null) return;
      }
    }
    for (const value of Object.values(node)) walk(value, depth + 1);
  };
  walk(parsed, 0);
  return found;
}

export function extractManifest(text) {
  const literal = manifestFromLiteral(text);
  return literal === null ? manifestFromJson(text) : literal;
}

const COMMIT_BOUNDARY_RE =
  /(?:^|[;&|(\n`{])\s*(?:command\s+|\w+=\S*\s+)*git(?:\s+(?:-[Cc]\s+(?:'[^']*'|"[^"]*"|[^\s'"]\S*)|--?[\w-]+(?:=(?:'[^']*'|"[^"]*"|[^\s'"]\S*))?))*\s+commit\b(?![-_])/;

/**
 * @cc [label:security] gate.raw-commit
 * This pattern matches `git commit`, including `--amend`, at the start of the text or after
 * `;`, `&`, `|`, `(`, `{`, a backtick or a newline. Before `git` it allows `command` and
 * `VAR=value` prefixes; between `git` and `commit` it allows `-C <value>`, `-c <value>`,
 * and long or short options written as one word (`--name` or `--name=value`).
 * A here-document body is excluded only when its delimiter is quoted, its opening line contains
 * no pipe or shell/eval/source/lone-dot word, the redirect is outside quotes (even counts of
 * unescaped single and double quotes precede it), and a closing delimiter line exists.
 * Everything else, including quoted command-line mentions, remains matched. Known misses are
 * a commit after a shell keyword such as `then`
 * or `do`, a long option with a separate value such as `--git-dir .git`, other prefixes such as
 * `env` or `sudo`, aliases, wrapper scripts, and command names produced by expansion.
 * @param {unknown} command
 * @returns {boolean}
 */
export function rawCommitIn(command) {
  if (typeof command !== "string") return false;
  const lines = command.split("\n");
  const kept = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    kept.push(line);
    const redirects =
      /(?<!<)<<(?!<)(-)?\s*(?:'([^']+)'|"([^"]+)"|\\([^\s;|&<>()'"]+)|([^\s;|&<>()'"]+))/g;
    for (const match of line.matchAll(redirects)) {
      const before = line.slice(0, match.index).replace(/\\./g, "");
      if (
        match[5] ||
        line.includes("|") ||
        /\b(?:sh|bash|zsh|dash|eval|source)\b|(?:^|[\s;&|()])\.(?=$|[\s;&|()])/.test(line) ||
        (before.match(/'/g)?.length ?? 0) % 2 ||
        (before.match(/"/g)?.length ?? 0) % 2
      )
        return COMMIT_BOUNDARY_RE.test(command);
      const delimiter = match[2] ?? match[3] ?? match[4];
      let end = i + 1;
      while (
        end < lines.length &&
        (match[1] ? lines[end].replace(/^\t+/, "") : lines[end]) !== delimiter
      )
        end++;
      if (end === lines.length) return COMMIT_BOUNDARY_RE.test(command);
      i = end;
    }
  }
  return COMMIT_BOUNDARY_RE.test(kept.join("\n"));
}

export const COMMIT_CLEAN_CMD = "git status --porcelain --untracked-files=no";
export function hashContent(content) {
  return createHash("sha256").update(content).digest("hex").slice(0, 16);
}
export function readSnapshot(path, maxBytes = 2 * 1024 * 1024) {
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    const content = readFileSync(path, "utf8");
    return content.length > maxBytes ? null : content;
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  }
}
