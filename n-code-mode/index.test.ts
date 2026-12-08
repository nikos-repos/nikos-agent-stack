import { beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as zod from "@oh-my-pi/omptype/zod";
import type {
  BeforeAgentStartEvent,
  BeforeAgentStartEventResult,
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
  ToolResultEvent,
  ToolResultEventResult,
} from "@oh-my-pi/pi-coding-agent";
import { workspace } from "../test-workspace.ts";
import nCodeMode from "./index.ts";

const sessionEvents = ["session_start", "session_switch", "session_branch"] as const;
type Hooks = {
  before_agent_start: (
    event: BeforeAgentStartEvent,
    ctx: ExtensionContext,
  ) => Promise<BeforeAgentStartEventResult>;
  tool_result: (
    event: ToolResultEvent,
    ctx: ExtensionContext,
  ) => Promise<ToolResultEventResult | undefined>;
} & Record<(typeof sessionEvents)[number], () => void>;

function host() {
  const hooks: Partial<Hooks> = {};
  const tools = new Map<string, ToolDefinition>();
  nCodeMode({
    zod,
    on<K extends keyof Hooks>(name: K, callback: Hooks[K]) {
      hooks[name] = callback;
    },
    registerTool(tool: ToolDefinition) {
      tools.set(tool.name, tool);
    },
  } as unknown as ExtensionAPI);
  return { hooks, tools, context: { cwd: workspace } as ExtensionContext };
}

function noticeText(result: ToolResultEventResult | undefined) {
  const notice = result?.content?.[1];
  return notice?.type === "text" ? notice.text : undefined;
}

const doctrine = (await Bun.file(new URL("./doctrine.md", import.meta.url)).text()).trimEnd();
const start = {
  type: "before_agent_start",
  reason: "prompt",
  prompt: "Inspect changes.",
  systemPrompt: ["Host policy", "Project policy"],
} satisfies BeforeAgentStartEvent;

function expectStandardsOnly(segments: string[] | undefined) {
  expect(segments?.slice(0, 2)).toEqual(["Host policy", "Project policy"]);
  expect(segments).toHaveLength(3);
  expect(segments?.[2]).toStartWith("## Coding Standards");
  expect(segments?.[2]).not.toContain("## Contracts");
  expect(doctrine.startsWith(segments?.[2] ?? "-")).toBe(true);
}

test("outside a Git work tree, before_agent_start appends only the coding standards", async () => {
  const { hooks, context } = host();
  expectStandardsOnly((await hooks.before_agent_start?.(start, context))?.systemPrompt);
});

describe("in a Git work tree", () => {
  beforeEach(() => {
    execFileSync("git", ["init", "--quiet"], { cwd: workspace, env: process.env });
  });

  const contracts = "@cc [label:architecture] repo-policy\nKeep I/O at the edge.\n";
  const read = (path: string) =>
    ({
      type: "tool_result",
      toolCallId: "read-1",
      toolName: "read",
      input: { path },
      isError: false,
      content: [{ type: "text", text: "1:line" }],
      details: undefined,
    }) satisfies ToolResultEvent;
  const edit = (path: string) =>
    ({
      type: "tool_result",
      toolCallId: "edit-1",
      toolName: "edit",
      input: {},
      isError: false,
      content: [{ type: "text", text: "Edited one file." }],
      details: { perFileResults: [{ path }] },
    }) satisfies ToolResultEvent;

  describe("that tracks only a README, a LICENSE and a .gitignore", () => {
    beforeEach(() => {
      writeFileSync(join(workspace, "README.md"), "# project\n");
      writeFileSync(join(workspace, "LICENSE"), "MIT License\n");
      writeFileSync(join(workspace, ".gitignore"), "node_modules/\n");
      execFileSync("git", ["add", "README.md", "LICENSE", ".gitignore"], {
        cwd: workspace,
        env: process.env,
      });
    });

    test("the repository has no code to match yet, so it gets the full doctrine", async () => {
      const { hooks, context } = host();
      expect((await hooks.before_agent_start?.(start, context))?.systemPrompt).toEqual([
        "Host policy",
        "Project policy",
        doctrine,
      ]);
    });
  });

  describe("that tracks one line of code while grep.patternType is fixed", () => {
    beforeEach(() => {
      writeFileSync(join(workspace, "app.py"), "print(1)\n");
      execFileSync("git", ["config", "grep.patternType", "fixed"], {
        cwd: workspace,
        env: process.env,
      });
      execFileSync("git", ["add", "app.py"], { cwd: workspace, env: process.env });
    });

    test("the line still counts as code, so the repository gets only the coding standards", async () => {
      const { hooks, context } = host();
      expectStandardsOnly((await hooks.before_agent_start?.(start, context))?.systemPrompt);
    });
  });

  test("an edit in a repository git cannot open still reports why", async () => {
    const { hooks, context } = host();
    writeFileSync(join(workspace, ".git", "config"), "[[[broken\n");
    writeFileSync(join(workspace, "x.ts"), "export const x = 1;\n");
    expect(noticeText(await hooks.tool_result?.(edit("x.ts"), context))).toContain(
      "fatal: bad config line 1",
    );
  });

  describe("that tracks code without a contract", () => {
    beforeEach(() => {
      writeFileSync(join(workspace, "code.ts"), "export const code = 1;\n");
      execFileSync("git", ["add", "code.ts"], { cwd: workspace, env: process.env });
    });

    test("an edit that adds the repository's first contract brings the contract rules from the next agent start", async () => {
      const { hooks, context } = host();
      expectStandardsOnly((await hooks.before_agent_start?.(start, context))?.systemPrompt);
      writeFileSync(join(workspace, "first.ts"), "// @cc [label:product] first\n// first holds.\n");
      await hooks.tool_result?.(edit("first.ts"), context);
      expect((await hooks.before_agent_start?.(start, context))?.systemPrompt).toEqual([
        "Host policy",
        "Project policy",
        doctrine,
      ]);
    });

    test("a repository without a tracked contract gets only the coding standards and no read notice", async () => {
      const { hooks, context } = host();
      writeFileSync(join(workspace, "CONTRACTS"), contracts);
      writeFileSync(join(workspace, "y.ts"), "// @cc [label:product] y-rule\n// y holds.\n");
      expectStandardsOnly((await hooks.before_agent_start?.(start, context))?.systemPrompt);
      expect(await hooks.tool_result?.(read("y.ts:1-5"), context)).toBeUndefined();
    });

    test("edit notices preserve the result, repeat findings and surface governing contracts once per session", async () => {
      const finding = "changed.ts:1: invalid @cc directive";
      const policy = "CONTRACTS:1\tarchitecture\trepo-policy\tKeep I/O at the edge.";
      const { hooks, context } = host();
      writeFileSync(
        join(workspace, "CONTRACTS"),
        "@cc [label:architecture] repo-policy\nKeep I/O at the edge.\n",
      );
      writeFileSync(join(workspace, "changed.ts"), "// @cc[label:product] joined\n");
      writeFileSync(join(workspace, "failed.ts"), "// @cc[label:product] joined\n");
      const event = {
        type: "tool_result",
        toolCallId: "edit-1",
        toolName: "edit",
        input: {},
        isError: false,
        content: [{ type: "text", text: "Edited one file." }],
        details: { perFileResults: [{ path: "changed.ts" }, { path: "failed.ts", isError: true }] },
      } satisfies ToolResultEvent;
      const report = () => hooks.tool_result?.(event, context);
      expect(await hooks.tool_result?.({ ...event, isError: true }, context)).toBeUndefined();
      expect(
        await hooks.tool_result?.(
          {
            ...event,
            toolName: "read",
            input: { path: "changed.ts" },
            details: undefined,
          },
          context,
        ),
      ).toBeUndefined();
      const first = await report();
      expect(first?.content).toHaveLength(2);
      expect(first?.content?.[0]).toEqual({ type: "text", text: "Edited one file." });
      const firstNotice = noticeText(first);
      expect(firstNotice).toContain(policy);
      expect(firstNotice).toContain(finding);
      expect(firstNotice).not.toContain("failed.ts");
      const repeatNotice = noticeText(await report());
      expect(repeatNotice).toContain(finding);
      expect(repeatNotice).not.toContain(policy);
      for (const reset of sessionEvents) {
        hooks[reset]?.();
        expect(noticeText(await report())).toContain(policy);
      }
      writeFileSync(join(workspace, "changed.ts"), "export const value = 1;\n");
      expect(
        await hooks.tool_result?.(
          {
            ...event,
            details: { perFileResults: [{ path: "changed.ts" }] },
          },
          context,
        ),
      ).toBeUndefined();
      mkdirSync(join(workspace, "bad", "CONTRACTS"), { recursive: true });
      writeFileSync(join(workspace, "bad", "x.ts"), "export const x = 1;\n");
      expect(noticeText(await hooks.tool_result?.(edit("bad/x.ts"), context))).toContain(
        "ncm could not list contracts for bad/x.ts",
      );
    });
  });

  describe("that tracks a contract", () => {
    beforeEach(() => {
      writeFileSync(join(workspace, "x.ts"), "// @cc [label:product] x-rule\n// x holds.\n");
      execFileSync("git", ["add", "x.ts"], { cwd: workspace, env: process.env });
    });

    test("the doctrine carries the contract rules, decided once per session", async () => {
      const { hooks, context } = host();
      const turn = async () => (await hooks.before_agent_start?.(start, context))?.systemPrompt;
      const first = await turn();
      expect(first).toEqual(["Host policy", "Project policy", doctrine]);
      writeFileSync(join(workspace, "x.ts"), "export const x = 1;\n");
      expect(await turn()).toEqual(first);
      hooks.session_start?.();
      expectStandardsOnly(await turn());
    });

    test("a read surfaces the file's governing contracts once, and a later edit does not repeat them", async () => {
      const { hooks, context } = host();
      writeFileSync(join(workspace, "CONTRACTS"), contracts);
      const first = await hooks.tool_result?.(read("x.ts:1-5"), context);
      expect(first?.content?.[0]).toEqual({ type: "text", text: "1:line" });
      expect(noticeText(first)).toBe(
        "\n[n-code-mode]\ncontracts that govern x.ts:\nCONTRACTS:1\tarchitecture\trepo-policy\tKeep I/O at the edge.\nx.ts:1\tproduct\tx-rule\tx holds.",
      );
      expect(await hooks.tool_result?.(read("x.ts:raw"), context)).toBeUndefined();
      expect(await hooks.tool_result?.(edit("x.ts"), context)).toBeUndefined();
    });

    test("an edit that adds a file's first contract lists it, though a read found none before", async () => {
      const { hooks, context } = host();
      writeFileSync(join(workspace, "y.ts"), "export const y = 1;\n");
      expect(await hooks.tool_result?.(read("y.ts"), context)).toBeUndefined();
      writeFileSync(join(workspace, "y.ts"), "// @cc [label:product] y-rule\n// y holds.\n");
      expect(noticeText(await hooks.tool_result?.(edit("y.ts"), context))).toBe(
        "\n[n-code-mode]\ncontracts that govern y.ts:\ny.ts:1\tproduct\ty-rule\ty holds.",
      );
    });

    describe("and src/unique.ts governed by src/CONTRACTS", () => {
      const listing =
        "src/CONTRACTS:1\tarchitecture\trepo-policy\tKeep I/O at the edge.\nsrc/unique.ts:1\tproduct\tunique\tunique holds.";
      beforeEach(() => {
        mkdirSync(join(workspace, "src"));
        writeFileSync(join(workspace, "src", "CONTRACTS"), contracts);
        writeFileSync(
          join(workspace, "src", "unique.ts"),
          "// @cc [label:product] unique\n// unique holds.\n",
        );
      });

      test("a read the host resolved to another path surfaces the resolved file's contracts", async () => {
        const { hooks, context } = host();
        const resolved = {
          ...read("unique.ts"),
          details: { resolvedPath: join(workspace, "src", "unique.ts") },
        };
        expect(noticeText(await hooks.tool_result?.(resolved, context))).toBe(
          `\n[n-code-mode]\ncontracts that govern src/unique.ts:\n${listing}`,
        );
      });

      test("a read through a symlink lists the real file's contracts, once for both names", async () => {
        const { hooks, context } = host();
        symlinkSync(join("src", "unique.ts"), join(workspace, "alias.ts"));
        expect(noticeText(await hooks.tool_result?.(read("alias.ts:1-2"), context))).toBe(
          `\n[n-code-mode]\ncontracts that govern alias.ts:\n${listing}`,
        );
        expect(await hooks.tool_result?.(read("src/unique.ts"), context)).toBeUndefined();
      });
    });

    describe("and another repository nested in it", () => {
      beforeEach(() => {
        mkdirSync(join(workspace, "nested"));
        execFileSync("git", ["init", "--quiet"], {
          cwd: join(workspace, "nested"),
          env: process.env,
        });
        writeFileSync(
          join(workspace, "nested", "other.ts"),
          "// @cc [label:product] other\n// other holds.\n",
        );
      });

      test("a read of the nested repository's file shows nothing", async () => {
        const { hooks, context } = host();
        expect(await hooks.tool_result?.(read("nested/other.ts"), context)).toBeUndefined();
        expect(noticeText(await hooks.tool_result?.(read("x.ts"), context))).toContain("x-rule");
      });
    });
  });

  test("the read-only ncm tool requires a scope and flags scan failures, not findings, as tool errors", async () => {
    const { tools, context } = host();
    const tool = tools.get("ncm");
    expect(tool?.approval).toBe("read");
    expect(
      await tool?.execute("ncm-1", { command: "check" }, undefined, undefined, context),
    ).toEqual({
      isError: true,
      content: [
        {
          type: "text",
          text: expect.stringContaining('{"command":"check","paths":["src/file.ts"]}'),
        },
      ],
    });
    writeFileSync(join(workspace, "scope.ts"), "// @cc[label:product] joined\n");
    expect(
      await tool?.execute(
        "ncm-2",
        { command: "check", paths: ["scope.ts"] },
        undefined,
        undefined,
        context,
      ),
    ).toEqual({
      isError: false,
      content: [
        {
          type: "text",
          text: "scope.ts:1: invalid @cc directive\nncm: scope.ts: 1 findings in 1 files",
        },
      ],
    });
    expect(
      await tool?.execute(
        "ncm-3",
        { command: "check", paths: ["missing.ts"] },
        undefined,
        undefined,
        context,
      ),
    ).toEqual({
      isError: true,
      content: [{ type: "text", text: expect.stringContaining("no such path:") }],
    });
  });
});

test("a successful write outside any git repository appends nothing, since nothing can be checked there", async () => {
  const { hooks, context } = host();
  writeFileSync(join(workspace, "new.ts"), "export const value = 1;\n");
  expect(
    await hooks.tool_result?.(
      {
        type: "tool_result",
        toolCallId: "write-1",
        toolName: "write",
        isError: false,
        input: { path: "new.ts" },
        details: undefined,
        content: [{ type: "text", text: "Saved." }],
      },
      context,
    ),
  ).toBeUndefined();
});
