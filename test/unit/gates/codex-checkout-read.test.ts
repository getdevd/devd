import { describe, expect, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunDeps, RunRequest } from "../../../src/core/run.ts";
import * as codex from "../../../src/gates/review/codex.ts";
import { tempDir } from "../../helpers/tmp.ts";

const nl = (o: unknown) => `${JSON.stringify(o)}\n`;
const STDOUT =
  nl({ type: "item.started", item: { id: "i1", type: "command_execution" } }) +
  nl({ type: "item.completed", item: { type: "agent_message", text: '{"findings": []}' } });

async function ask(checkout: string) {
  const seen: RunRequest[] = [];
  const start = async (req: RunRequest, _deps: RunDeps) => {
    seen.push(req);
    return ok({
      pid: 1,
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: STDOUT,
      stderr: "",
      truncated: false,
      durationMs: 1,
    });
  };
  const clock = new FakeClock();
  const reviewer = codex.codexReviewerWith(start)({
    clock,
    logger: new MemoryLogger(clock),
    model: "latest",
    tool: "codex",
  });
  const reply = await reviewer.review("p", { schema: { type: "object" }, checkout });
  return { reviewer, reply, args: seen[0]?.args ?? [], cwd: seen[0]?.cwd };
}

describe("codex reviewer with a checkout", () => {
  test("reads the checkout under the read-only sandbox only", async () => {
    const checkout = tempDir();
    const { reviewer, args, cwd } = await ask(checkout);
    expect(reviewer.readsCheckout).toBe(true);
    expect(args[args.indexOf("-s") + 1]).toBe("read-only");
    expect(args[args.indexOf("-C") + 1]).toBe(checkout);
    expect(cwd).toBe(checkout);
    expect(args).toContain("--ignore-user-config");
    for (const flag of ["--add-dir", "--dangerously-bypass-approvals-and-sandbox", "--full-auto"])
      expect(args).not.toContain(flag);
    expect(args.join(" ")).not.toMatch(/workspace-write|danger-full-access/);
  });

  test("counts the shell reads of the call", async () => {
    const { reply } = await ask(tempDir());
    expect(reply.ok && reply.value.tool_calls).toBe(1);
  });
});

describe("a codex reviewer with a checkout watches its shell commands", () => {
  const started = (command: string) =>
    nl({ type: "item.started", item: { id: "i", type: "command_execution", command } });

  async function watched(command: string) {
    const clock = new FakeClock();
    const log = new MemoryLogger(clock);
    const start = async (_req: RunRequest, deps: RunDeps) => {
      deps.onSpawn?.(4001);
      deps.onStdout?.(started(command));
      return ok({
        pid: 4001,
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: started(command) + STDOUT,
        stderr: "",
        truncated: false,
        durationMs: 1,
      });
    };
    const signals: string[] = [];
    const groups: codex.GroupOps = {
      signal: (_p, s) => void signals.push(s),
      alive: () => false,
    };
    const reviewer = codex.codexReviewerWith(
      start,
      groups,
    )({
      clock,
      logger: log,
      model: "latest",
      tool: "codex",
    });
    const reply = await reviewer.review("p", { checkout: tempDir() });
    return { reply, records: log, signals };
  }

  test("a permitted read is logged with its operands", async () => {
    const { reply, records, signals } = await watched(
      `/bin/bash -lc 'rg -n frobnicateLedger ledger.ts'`,
    );
    expect(reply.ok).toBe(true);
    expect(signals).toEqual([]);
    expect(records.lines).toContainEqual(
      expect.objectContaining({
        kind: "review_tool_call",
        program: "rg",
        operands: ["frobnicateLedger", "ledger.ts"],
      }),
    );
  });

  test("any other command stops the process group", async () => {
    const { signals } = await watched(`/bin/bash -lc 'touch x'`);
    expect(signals).toContain("SIGTERM");
  });
});

describe("the four commands of the card", () => {
  const cases: [string, boolean][] = [
    ["cat ledger.ts", true],
    ["mv ledger.ts x", false],
    ["cat a | sh", false],
    ["cat ../outside", false],
  ];
  for (const [script, allowed] of cases) {
    test(`${script} is ${allowed ? "allowed" : "refused"}`, async () => {
      const marker = nl({
        type: "item.started",
        item: { id: "i", type: "command_execution", command: `/bin/bash -lc '${script}'` },
      });
      const clock = new FakeClock();
      const signals: string[] = [];
      const start = async (_req: RunRequest, deps: RunDeps) => {
        deps.onSpawn?.(4002);
        deps.onStdout?.(marker);
        return ok({
          pid: 4002,
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdout: marker + STDOUT,
          stderr: "",
          truncated: false,
          durationMs: 1,
        });
      };
      const groups: codex.GroupOps = {
        signal: (_p, s) => void signals.push(s),
        alive: () => false,
      };
      const reviewer = codex.codexReviewerWith(
        start,
        groups,
      )({ clock, logger: new MemoryLogger(clock), model: "latest", tool: "codex" });
      await reviewer.review("p", { checkout: tempDir() });
      expect(signals.includes("SIGTERM")).toBe(!allowed);
    });
  }
});
