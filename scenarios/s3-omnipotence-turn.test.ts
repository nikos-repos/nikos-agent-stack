/**
 * s3 — Omnipotence dispatch and completion
 * observes: j3.1–j3.4
 * setup: an installed synthetic blueprint and manifest extensions in a session with gates off.
 * steps: start /omnipotence, stop pending work, post a stale fence then an ok result, resume and stop.
 * pass when:
 * - j3.1: the task is delivered through one hidden next-turn message with the legacy effect keys.
 * - j3.2: stop blocks until the dispatched effect gets a result.
 * - j3.3: a stale fence errors; the correct result commits as `resolved_ok`.
 * - j3.4: resuming after the committed result ends in a `done` status and allows stop.
 */
import { expect, test } from "bun:test";
import { workspace } from "../test-workspace.ts";
import { configureGate, loadHost, runBin, writeBlueprint } from "./host.ts";

test("omnipotence dispatches a hidden task, blocks pending stop and finishes only with the current fence", async () => {
  configureGate("off");
  expect(
    runBin("omnipotence", workspace, "blueprint", "install", writeBlueprint(workspace)),
  ).toMatchObject({ code: 0, stderr: "" });
  await using host = await loadHost(workspace, "s3-omni");
  await host.emit("session_start");
  await host.command("omnipotence", 'pack.main {"request":"review the plan"}');
  expect(host.messages).toHaveLength(1);
  const [message, options] = host.messages[0];
  expect(message).toMatchObject({
    customType: "nikos-agent-stack.omnipotence.effect",
    display: false,
  });
  expect(options).toEqual({ deliverAs: "nextTurn", triggerTurn: true });
  if (typeof message === "string" || typeof message.content !== "string")
    throw new Error("expected a hidden task message");
  const effects: {
    runid: string;
    effectid: string;
    fence: number;
    inputhash: string;
    key: string;
    kind: string;
    input: unknown;
  }[] = JSON.parse(message.content.split("\n").at(-1)!);
  const [{ runid, effectid, fence, inputhash }] = effects;
  expect(effects).toEqual([
    {
      runid: expect.any(String),
      effectid: expect.any(String),
      fence: 1,
      inputhash: expect.stringMatching(/^[0-9a-f]{64}$/u),
      key: "work",
      kind: "task",
      input: { request: "review the plan" },
    },
  ]);
  expect(await host.stop("Waiting for the review.")).toEqual({
    decision: "block",
    reason: `active omnipotence run ${runid} still needs result for effect ${effectid}`,
  });

  const params = {
    runid,
    effectid,
    inputhash,
    fence,
    rootrunid: runid,
    status: "ok",
    value: { accepted: true },
  };
  const staleError = await host.tool("omnipotence_result", { ...params, fence: 2 }).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(staleError).toBeInstanceOf(Error);
  expect((staleError as Error).message).toBe("stale fence 2; current fence is 1");
  const result = await host.tool("omnipotence_result", params);
  expect(result.details).toMatchObject({
    status: "committed",
    effect: { id: effectid, status: "resolved_ok", value: { accepted: true } },
  });
  // The tool commits the result; the legacy resume command advances and announces that run.
  await host.command("omnipotence-resume");
  expect(host.statuses.get("omnipotence")).toBe("𓂀 pack.main · done");
  expect(await host.stop("The review was recorded.")).toBeUndefined();
});
