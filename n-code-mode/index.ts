import { existsSync, readFileSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { relative, resolve } from "node:path";
import type { ExtensionAPI, ReadToolResultEvent } from "@oh-my-pi/pi-coding-agent";
import {
  admit,
  type ContractUse,
  contractUse,
  formatFailure,
  formatResult,
  runCommand,
} from "./ncm.ts";

const doctrine = readFileSync(new URL("./doctrine.md", import.meta.url), "utf8").trimEnd();
const standards = doctrine.split("\n## Contracts")[0].trimEnd();
const uri = /^[a-z][a-z\d+.-]*:\/\//i;

function reasonSuffix(text: string): string {
  const reason = text.trim().replace(/[\r\n]+/g, " ");
  return reason ? `: ${reason}` : "";
}

/** the real path of the regular file at path, or undefined when there is none. */
async function canonicalFile(path: string): Promise<string | undefined> {
  try {
    const real = await realpath(path);
    return (await stat(real)).isFile() ? real : undefined;
  } catch {
    return undefined;
  }
}

/** the local paths a successful read returned, from the host's result metadata: one, or one per
 * member a delimited multi-path read returned. URL, internal-URI, and directory results name none,
 * and so does a single-target URI request, even one the host resolved to a file (`file://`).
 * without metadata, the request path with trailing OMP selectors (`:50-80`, `:raw`, ...) stripped
 * until it names an existing path. */
function readPaths({ input, details }: ReadToolResultEvent, cwd: string): string[] {
  const links = details?.displayReadTargetLinks;
  if (links)
    return links.filter(
      (link, index): link is string =>
        link !== null && !uri.test(details?.displayReadTargets?.[index] ?? ""),
    );
  const requested = input.path;
  const source = details?.meta?.source;
  if (
    typeof requested !== "string" ||
    uri.test(requested) ||
    details?.isDirectory ||
    details?.kind === "url" ||
    (source && source.type !== "path")
  )
    return [];
  const resolved = details?.resolvedPath ?? source?.value;
  if (resolved) return [resolved];
  let path = requested;
  while (!existsSync(resolve(cwd, path))) {
    const colon = path.lastIndexOf(":");
    if (colon <= path.lastIndexOf("/")) return [];
    path = path.slice(0, colon);
  }
  return [path];
}

type Session = {
  /** the session repository's root and whether it uses contracts; looked up on first need, and set
   * when an edit opts the repository in. */
  repository?: Promise<ContractUse | undefined>;
  /** real path -> its contract listing while pending or once shown; resolves to whether it showed. */
  listings: Map<string, Promise<boolean>>;
};

/** install contract tooling and session-scoped read and edit notices on the host. */
export default function nCodeMode(pi: ExtensionAPI): void {
  // @cc [label:product] session-state
  // session start, switch, and branch replace the session state whole. a handler captures it before
  // its first await, so one still running from the previous session cannot write into the new one.
  let session: Session;
  const reset = () => {
    session = { listings: new Map() };
  };
  reset();
  pi.on("session_start", reset);
  pi.on("session_switch", reset);
  pi.on("session_branch", reset);

  // @cc [label:product] scoped-doctrine
  // append the Coding Standards section on every agent start, and the Contracts section too when the
  // session's repository uses contracts (contract-use); others get no contract convention. the
  // decision is made once per session, and again when an edit or write adds a contract to a file of
  // that repository after it was decided to use none. the appended text therefore changes at most
  // once, when the repository opts in, and stays byte-identical across the other turns, so the prompt
  // cache keeps it.
  pi.on("before_agent_start", async ({ systemPrompt }, context) => ({
    systemPrompt: [
      ...systemPrompt,
      (await (session.repository ??= contractUse(context.cwd)))?.uses ? doctrine : standards,
    ],
  }));

  pi.registerTool({
    name: "ncm",
    label: "ncm",
    approval: "read",
    description:
      'check @cc contracts. JSON: {"command":"check","paths":["src/file.ts"]}; "list" shows contracts governing paths; "ledger" lists ceilings. paths is required; use ["."] for the current directory.',
    parameters: pi.zod
      .object({
        command: pi.zod.unknown().optional(),
        paths: pi.zod.unknown().optional(),
      })
      .passthrough(),
    execute: async (_toolCallId, args, signal, _onUpdate, context) => {
      const admitted = admit(args);
      if (!admitted.ok)
        return { content: [{ type: "text", text: admitted.reason }], isError: true };
      const { command, paths } = admitted;
      const lines: string[] = [];
      const targets = paths.map((path) => resolve(context.cwd, path));
      const status = await runCommand(
        command,
        targets,
        (result) => formatResult(result, (text) => lines.push(text)),
        signal,
      );
      return { content: [{ type: "text", text: lines.join("\n") }], isError: status === "error" };
    },
  });

  // the notice showing the governing contracts of file, a real path, under name, or undefined when a
  // listing for it is pending or was shown. readRoot is set for a read: the session's repository
  // root, outside which the listing fails before reading a file; a read stays silent on failure. an
  // edit waits for a pending listing and lists again unless it showed, since the edit may have added
  // the first contract or the listing may have failed; it reports a failure unless the file is in no
  // git repository.
  async function surface(state: Session, file: string, name: string, readRoot?: string) {
    const edit = readRoot === undefined;
    for (let pending = state.listings.get(file); pending; pending = state.listings.get(file))
      if (!edit || (await pending)) return undefined;
    let notice: string | undefined;
    let shown = false;
    const listing = runCommand(
      "list",
      [file],
      (result) => {
        if (result.kind === "error") {
          if (edit && !result.outsideGit)
            notice = `ncm could not list contracts for ${name}${reasonSuffix(formatFailure(result))}`;
        } else if (result.kind === "list" && result.contracts.length) {
          const lines: string[] = [];
          formatResult(result, (text) => lines.push(text), false);
          notice = `contracts that govern ${name}:\n${lines.join("\n")}`;
          shown = true;
        }
      },
      undefined,
      readRoot,
    ).then(() => {
      if (!shown) state.listings.delete(file);
      return shown;
    });
    state.listings.set(file, listing);
    await listing;
    return notice;
  }

  // @cc [label:product] read-notice
  // after a successful read, when the session's repository uses contracts, append the governing
  // contracts of each regular file the read returned that git places in that repository, not in a
  // repository nested in it; no file of another repository is opened. the files come from the host's
  // result metadata, else from the request path without its OMP selectors; URLs, internal URIs, and
  // directories name none. a file shows its contracts once per session, keyed by its real path,
  // whichever read or edit lists them first.
  // append nothing on failure: a read changes nothing, so a failed listing is noise.
  // @cc [label:product] edit-notice
  // after a successful edit or write, append ncm findings and the file's governing contracts unless
  // this session showed them already. a listing that found none or failed does not count as shown,
  // so an edit that adds a file's first contract shows it. each factory owns its notices, including
  // in-process subagents. append nothing when there are no findings or new contracts, unless the scan
  // or listing failed; a scan or listing that finds the file in no git work tree appends nothing,
  // since nothing can be checked there. include the reason for a failure when the CLI provides one.
  pi.on("tool_result", async (event, context) => {
    if (event.isError) return;
    const state = session;
    const notices: string[] = [];
    if (event.toolName === "read") {
      const repository = await (state.repository ??= contractUse(context.cwd));
      if (repository?.uses)
        for (const path of readPaths(event as ReadToolResultEvent, context.cwd)) {
          const file = resolve(context.cwd, path);
          const real = await canonicalFile(file);
          const name = relative(context.cwd, file);
          const notice = real && (await surface(state, real, name, repository.root));
          if (notice) notices.push(notice);
        }
    } else if (event.toolName === "edit" || event.toolName === "write") {
      const details =
        event.toolName === "edit"
          ? (event.details as
              | { path?: string; perFileResults?: Array<{ path: string; isError?: boolean }> }
              | undefined)
          : undefined;
      const files = new Set<string>();
      if (event.toolName === "edit" && details?.perFileResults?.length) {
        for (const item of details.perFileResults) {
          if (!item.isError && item.path) files.add(resolve(context.cwd, item.path));
        }
      } else {
        const path =
          event.toolName === "write" ? event.input.path : (details?.path ?? event.input.path);
        if (typeof path === "string" && path) files.add(resolve(context.cwd, path));
      }
      const findings: string[] = [];
      for (const file of files) {
        const real = await canonicalFile(file);
        if (!real) continue;
        const name = relative(context.cwd, file) || ".";
        let declaredIn: string | undefined;
        const status = await runCommand("check", [real], (result) => {
          if (result.kind === "error") {
            if (!result.outsideGit)
              notices.push(`ncm could not scan ${name}${reasonSuffix(formatFailure(result))}`);
          } else {
            formatResult(result, (text) => findings.push(text), false);
            if (result.kind === "check" && result.scan.contracts.length) declaredIn = result.root;
          }
        });
        if (status === "error") continue;
        if (declaredIn) {
          const repository = await (state.repository ??= contractUse(context.cwd));
          if (repository?.root === declaredIn && !repository.uses)
            state.repository = Promise.resolve({ root: declaredIn, uses: true });
        }
        const notice = await surface(state, real, name);
        if (notice) notices.push(notice);
      }
      if (findings.length) notices.unshift(`findings:\n${findings.join("\n")}`);
    }
    if (!notices.length) return;
    return {
      content: [...event.content, { type: "text", text: `\n[n-code-mode]\n${notices.join("\n")}` }],
    };
  });
}
