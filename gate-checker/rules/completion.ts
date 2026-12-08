import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ChangeSet, Env, Finding } from "../contract.ts";

const defaultForbiddenMarkers = [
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
const codeExtensions: Record<string, true> = {
  ".ts": true,
  ".tsx": true,
  ".js": true,
  ".jsx": true,
  ".mjs": true,
  ".cjs": true,
  ".py": true,
  ".rs": true,
  ".go": true,
  ".java": true,
  ".rb": true,
  ".sh": true,
  ".c": true,
  ".h": true,
  ".cpp": true,
  ".cs": true,
  ".swift": true,
  ".kt": true,
};

export function loadForbiddenMarkers(
  repoRoot: string,
  markersPath?: string | null,
): readonly string[] {
  const path = markersPath?.trim()
    ? resolve(markersPath)
    : resolve(repoRoot, ".omp/gates-markers.txt");
  let source: string;
  try {
    source = readFileSync(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return defaultForbiddenMarkers;
    throw error;
  }
  const extra = source
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
  return defaultForbiddenMarkers.concat(extra);
}

function homePathConditions(env: Env): RegExp[] {
  const root = env.PI_CODING_AGENT_DIR || join(homedir(), ".omp", "agent");
  const path = join(root, "rules", "no-absolute-home-path.md");
  let source: string;
  try {
    source = readFileSync(path, "utf8");
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "ENOENT" || error.code === "ENOTDIR")
    )
      throw new Error(`${path}: home-path rule file is missing`);
    throw error;
  }
  const frontMatter = source.match(/^---[ \t]*\r?\n((?:[^\n]*\n)*?)---[ \t]*(?:\r?\n|$)/);
  if (!frontMatter) throw new Error(`${path}: missing YAML front matter`);
  let rule: unknown;
  try {
    rule = Bun.YAML.parse(frontMatter[1]);
  } catch (error) {
    throw new Error(`${path}: cannot parse YAML front matter: ${String(error)}`);
  }
  const patterns =
    rule && typeof rule === "object" && "condition" in rule ? rule.condition : undefined;
  if (!Array.isArray(patterns)) throw new Error(`${path}: missing a YAML condition list`);
  if (!patterns.length) throw new Error(`${path}: condition list is empty`);
  return patterns.map((pattern, index) => {
    if (typeof pattern !== "string" || !pattern.trim())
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

export function appendMarkerFindings(
  added: ChangeSet["added"],
  markers: readonly string[],
  findings: Finding[],
): void {
  if (!added.size || !markers.length) return;
  const lowered = markers.map((marker) => [marker, marker.toLowerCase()]);
  for (const [path, lines] of added) {
    const dot = path.lastIndexOf(".");
    if (dot < 0 || !codeExtensions[path.slice(dot).toLowerCase()]) continue;
    for (const { line, text } of lines) {
      const lowerText = text.toLowerCase();
      for (const [marker, needle] of lowered) {
        if (lowerText.includes(needle))
          findings.push({
            rule: "unfinished_code_marker",
            detail: `\`${path}\` line ${line}: this turn added a forbidden marker "${marker}" — implement it or remove it.`,
          });
      }
    }
  }
}

export function appendHomePathFindings(
  added: ChangeSet["added"],
  env: Env,
  findings: Finding[],
): void {
  let conditions: RegExp[] | undefined;
  for (const [path, lines] of added) {
    if (!lines.length) continue;
    if (conditions === undefined) {
      try {
        conditions = homePathConditions(env);
      } catch (error) {
        findings.push({
          rule: "hardcoded_home_path",
          detail: `home-path conditions could not be loaded: ${String(error)}`,
        });
        return;
      }
    }
    for (const { line, text } of lines) {
      for (const condition of conditions) {
        if (condition.test(text))
          findings.push({
            rule: "hardcoded_home_path",
            detail: `${path} line ${line}: added line contains an absolute home path; use a relative path, environment variable or configuration`,
          });
      }
    }
  }
}
