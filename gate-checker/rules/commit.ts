const commitBoundary =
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
 */
export function rawCommitIn(command: unknown): boolean {
  if (typeof command !== "string") return false;
  if (!command.includes("<<")) return commitBoundary.test(command);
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
        return commitBoundary.test(command);
      const delimiter = match[2] ?? match[3] ?? match[4];
      let end = i + 1;
      while (
        end < lines.length &&
        (match[1] ? lines[end].replace(/^\t+/, "") : lines[end]) !== delimiter
      )
        end++;
      if (end === lines.length) return commitBoundary.test(command);
      i = end;
    }
  }
  return commitBoundary.test(kept.join("\n"));
}
