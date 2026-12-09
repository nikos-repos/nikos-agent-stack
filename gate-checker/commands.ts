import { spawn } from "node:child_process";
import type { Commands, Finding, VerifyRun } from "./contract.ts";
import { git } from "./git.ts";

const commandOutputLimit = 64 * 1024;

function appendCommandTail(previous: Buffer, chunk: Buffer): Buffer {
  if (chunk.length > commandOutputLimit) return Buffer.from(chunk.subarray(-commandOutputLimit));
  if (chunk.length === commandOutputLimit || !previous.length) return chunk;
  return Buffer.concat([
    previous.subarray(Math.max(0, previous.length + chunk.length - commandOutputLimit)),
    chunk,
  ]);
}

function parseGateCommand(command: string): { argv: string[] } | { refusal: string } {
  const text = command.trim();
  if (!text)
    return {
      refusal:
        "gate commands run without a shell as one program with plain arguments; name a program, script, or package script.",
    };

  const argv = text.split(/\s+/);
  const program = argv[0];
  const token =
    program.slice(program.lastIndexOf("/") + 1) === "cd"
      ? program
      : argv.find((arg) => /[|&;<>()$`\\"'*~]/.test(arg));
  const syntax = token
    ? JSON.stringify(token)
    : /[\r\n\u2028\u2029]/.test(text)
      ? "a line break"
      : null;
  if (syntax)
    return {
      refusal: `gate commands run without a shell as one program with plain arguments; ${syntax} needs a shell, so put those steps in a script or a package script and name it here.`,
    };
  return { argv };
}

const commandTimeoutMs = 15 * 60 * 1000;
const commandTimeout = `${commandTimeoutMs / 60_000} minutes`;

/**
 * `started` is false when the program never ran (not found, not executable), as opposed to a run that failed;
 * `timedOut` is true when the gate killed it at the time limit. `output` is only what the program printed;
 * `status` says how it ended: the spawn error, the timeout, or its exit code or signal.
 */
type CommandResult = {
  started: boolean;
  timedOut: boolean;
  passed: boolean;
  stdout: string;
  output: string;
  status: string;
};

/**
 * @cc [label:architecture] gate.command-process-boundary
 * Gate commands run in detached POSIX process groups; a timed-out group is killed and reaped before a decision returns.
 * Output capture is capped at 64 KiB per stream, so verbosity cannot turn a successful exit into failure.
 */
function runGateCommand(cwd: string, argv: string[]): Promise<CommandResult> {
  const { promise, resolve } = Promise.withResolvers<CommandResult>();
  let child;
  try {
    child = spawn(argv[0], argv.slice(1), {
      cwd,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    const status = String(error);
    resolve({ started: false, timedOut: false, passed: false, stdout: "", output: "", status });
    return promise;
  }
  let stdout: Buffer = Buffer.alloc(0);
  let stderr = stdout;
  let failure: string | null = null;
  let timedOut = false;
  child.stdout.on("data", (chunk: Buffer) => {
    stdout = appendCommandTail(stdout, chunk);
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr = appendCommandTail(stderr, chunk);
  });
  child.once("error", (error) => {
    failure = error.message;
  });
  const timer = setTimeout(() => {
    timedOut = true;
    failure = `command timed out after ${commandTimeout}`;
    if (child.pid)
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
  }, commandTimeoutMs);
  child.once("close", (code, signal) => {
    clearTimeout(timer);
    const stdoutText = stdout.toString("utf-8");
    resolve({
      // a child that failed to spawn has no pid; its error event names the cause.
      started: child.pid !== undefined,
      timedOut,
      passed: code === 0 && failure === null,
      stdout: stdoutText,
      output: `${stdoutText}${stderr.toString("utf-8")}`.trim(),
      status: failure ?? `command exited with ${signal ?? code}`,
    });
  });
  return promise;
}

/**
 * @cc [label:security] gate.verify-request-root
 * The verifier is selected for the request's Git common directory when its root is bound.
 * It starts directly in that root; no shell operator can redirect it or mask its exit status.
 * It is still trusted to test that root, since it can change directories or take flags such as -C.
 */
async function runVerifyGate(cwd: string, command: string): Promise<VerifyRun> {
  // a refused or unstartable command is a configuration problem only the user can fix, so it warns.
  const parsed = parseGateCommand(command);
  if ("refusal" in parsed)
    return {
      failure: {
        rule: "verify_command_failed",
        severity: "warn",
        detail: `configured verify command ${JSON.stringify(command)}: ${parsed.refusal}`,
      },
      kind: null,
      tail: "",
    };
  const result = await runGateCommand(cwd, parsed.argv);
  const tail = result.output.split("\n").slice(-20).join("\n");
  if (result.passed) return { failure: null, kind: null, tail };
  if (!result.started)
    return {
      failure: {
        rule: "verify_command_failed",
        severity: "warn",
        detail: `configured verify command ${JSON.stringify(command)} could not start: ${result.status}`,
      },
      kind: null,
      tail,
    };
  const ended = result.timedOut ? `timed out after ${commandTimeout}` : "exited non-zero";
  const shown = tail
    ? `last output:\n   ${tail.replace(/\n/g, "\n   ")}`
    : `no output; ${result.status}.`;
  return {
    failure: {
      rule: "verify_command_failed",
      detail: `\`${command}\` ${ended}. the change is not verified. fix the failure, do not weaken the test.\n   ${shown}`,
    },
    kind: result.timedOut ? "timeout" : "exit",
    tail,
  };
}

function complexityOutput(output: string): string | null {
  const text = output.trim();
  if (!text) return null;
  try {
    const reports = JSON.parse(text);
    if (Array.isArray(reports)) {
      const findings: string[] = [];
      for (const report of reports)
        for (const message of report.messages ?? []) {
          const path = report.filePath || report.file || "changed file";
          const detail = message.message || "complexity threshold exceeded";
          const line = Number.isInteger(message.line) ? `:${message.line}` : "";
          const score = String(detail).match(/\bcomplexity(?:\s+of|:)\s+(\d+)/i)?.[1];
          findings.push(`${path}${line}: ${score ? `complexity ${score}; ` : ""}${detail}`);
        }
      return findings.length ? findings.slice(-20).join("\n") : null;
    }
  } catch {
    // Linters can also report plain text or truncated JSON.
  }
  return text.split("\n").slice(-20).join("\n");
}

async function runComplexityGate(
  cwd: string,
  command: string,
  changedFiles: ReadonlySet<string>,
): Promise<Finding | null> {
  if (!changedFiles.size) return null;
  const parsed = parseGateCommand(command);
  if ("refusal" in parsed)
    return {
      rule: "complexity_check_failed",
      severity: "warn",
      detail: `configured complexity command ${JSON.stringify(command)}: ${parsed.refusal}`,
    };
  for (const path of [...changedFiles].sort()) parsed.argv.push(path);
  const result = await runGateCommand(cwd, parsed.argv);
  const detail = complexityOutput(result.passed ? result.stdout : result.output || result.status);
  if (!result.passed)
    return {
      rule: "complexity_check_failed",
      severity: "warn",
      detail: `complexity linter could not complete for changed files:\n   ${(detail ?? "linter failed without output").replace(/\n/g, "\n   ")}`,
    };
  return detail
    ? {
        rule: "complexity_check_failed",
        severity: "warn",
        detail: `complexity linter reported findings for changed files:\n   ${detail.replace(/\n/g, "\n   ")}`,
      }
    : null;
}

function runCommitGate(cwd: string): Finding | null {
  let dirty: string;
  try {
    dirty = git(cwd, ["status", "--porcelain", "--untracked-files=no"]).trim();
  } catch (error) {
    return {
      rule: "repo_state_unreadable",
      detail: `the working tree's commit state could not be read: ${String(error)}`,
    };
  }
  return dirty
    ? {
        rule: "uncommitted_changes",
        detail: `the working tree still carries uncommitted changes to tracked files. commit this unit of work before yielding (one logical change = one commit).\n   ${dirty.split("\n").slice(0, 20).join("\n   ")}`,
      }
    : null;
}

export const commands: Commands = {
  parse: parseGateCommand,
  verify: runVerifyGate,
  complexity: runComplexityGate,
  commitState: runCommitGate,
};
