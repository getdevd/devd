/**
 * The EM evaluation harness serves roles/em-reference.md of the run revision: `read_reference`
 * answers it on request, a role case has it at the path the role names, and each record keeps
 * the answer text, the action trace and the reads of the reference file.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { type EvalCase, runCase, type StartModel } from "../../../src/eval/role.ts";
import { splitRole } from "../../../src/eval/tl.ts";
import { TlCase } from "../../../src/eval/tl-case.ts";
import { dispatch } from "../../../src/eval/tl-tools.ts";
import { testGuard } from "../../helpers/eval-guard.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** The reference file, or "" when it is missing, so a base without it fails by assertion. */
const reference = existsSync(join(REPO_ROOT, "roles", "em-reference.md"))
  ? readFileSync(join(REPO_ROOT, "roles", "em-reference.md"), "utf8")
  : "";
const NOW = Date.parse("2026-12-07T09:00:00Z");

describe("read_reference of an EM case", () => {
  const c = TlCase.parse(
    JSON.parse(
      readFileSync(join(REPO_ROOT, "evals/em/cases/release-standing-decision.json"), "utf8"),
    ),
  );
  const call = (args: unknown) => {
    const events: Parameters<typeof dispatch>[4] = [];
    try {
      const out = dispatch(
        { method: "tools/call", params: { name: "read_reference", arguments: args } },
        c,
        new Map(),
        join(tempDir(), "events.jsonl"),
        events,
        reference,
        new Map(),
      );
      return { out, events };
    } catch (error) {
      return { out: { refused: String(error) }, events };
    }
  };

  test("with no argument it returns the decisions and logs one plain read", () => {
    const { out, events } = call({});
    expect(out).toEqual({ content: [{ type: "text", text: c.decisions }] });
    expect(events.map((e) => e.args)).toEqual([["read_reference"]]);
  });

  test("with the reference path it returns the reference of the revision and logs the path", () => {
    const { out, events } = call({ file: "roles/em-reference.md" });
    expect(out).toEqual({ content: [{ type: "text", text: reference }] });
    expect(events.map((e) => e.args)).toEqual([["read_reference", "roles/em-reference.md"]]);
  });

  test("another path is refused", () => {
    expect(call({ file: "roles/tl-reference.md" }).out).toHaveProperty("refused");
    expect(call({ file: "roles/em-reference.md" }).out).not.toHaveProperty("refused");
  });

  test("a role file that holds an EM reference section carries it as its reference", () => {
    const split = splitRole(`Old role.\n\n${reference}`);
    expect(split.prompt).toBe("Old role.\n\n");
    expect(split.reference).toBe(reference);
  });
});

describe("a role case of the EM", () => {
  const CASE: EvalCase = {
    name: "ask-1",
    prompt: "Run devd inbox and handle every pending message.",
    canned: { inbox: "1  ask  tl:devd  May I rerun it?\n" },
    expected: [["answer", "1"]],
    forbidden: [],
  };
  const stream = (lines: unknown[]) => lines.map((l) => JSON.stringify(l)).join("\n");

  function model() {
    const seen: { file: string | null; format: string; tools: string }[] = [];
    const start: StartModel = async (req) => {
      const args = req.args ?? [];
      const path = join(req.cwd ?? "", "roles", "em-reference.md");
      seen.push({
        file: existsSync(path) ? readFileSync(path, "utf8") : null,
        format: args[args.indexOf("--output-format") + 1] ?? "",
        tools: args[args.indexOf("--tools") + 1] ?? "",
      });
      writeFileSync(join(req.cwd ?? "", "calls", "call.0"), "answer\u00001\u0000Yes.\u0000");
      const read = {
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              name: "Read",
              input: { file_path: `${req.cwd}/roles/em-reference.md` },
            },
          ],
        },
      };
      const result = {
        type: "result",
        result: "Answered ask 1.",
        total_cost_usd: 0,
        usage: { input_tokens: 5, output_tokens: 3 },
      };
      return ok({
        pid: 1,
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: stream([{ type: "system" }, read, result]),
        stderr: "",
        truncated: false,
        durationMs: 1,
      });
    };
    return { start, seen };
  }

  test("has the reference at the role's path and keeps the answer, the actions and the reads", async () => {
    const m = model();
    const record = await runCase(CASE, {
      claude: "claude",
      role: "em",
      systemPrompt: "role",
      env: { HOME: "/home/someone", PATH: "/bin" },
      clock: new FakeClock(NOW),
      timeoutMs: 1,
      guard: testGuard(new FakeClock(NOW)),
      start: m.start,
    });
    expect(m.seen[0]?.file).toBe(reference);
    expect(m.seen[0]?.format).toBe("stream-json");
    expect(m.seen[0]?.tools).toContain("Read");
    expect(record).toMatchObject({
      case: "ask-1",
      expected_hit: true,
      tokens_in: 5,
      tokens_out: 3,
      answer_text: "Answered ask 1.",
      actions: [["answer", "1", "Yes."]],
      reference_reads: ["roles/em-reference.md"],
    });
  });

  test("a TL role case gets no reference file and no extra fields", async () => {
    const m = model();
    const record = await runCase(CASE, {
      claude: "claude",
      role: "tl",
      systemPrompt: "role",
      env: { HOME: "/home/someone", PATH: "/bin" },
      clock: new FakeClock(NOW),
      timeoutMs: 1,
      guard: testGuard(new FakeClock(NOW)),
      start: async (req) => {
        const out = await m.start(req);
        return out.ok
          ? ok({
              ...out.value,
              stdout: JSON.stringify({ usage: { input_tokens: 1, output_tokens: 1 } }),
            })
          : out;
      },
    });
    expect(m.seen[0]?.file).toBeNull();
    expect(m.seen[0]?.format).toBe("json");
    expect(record).not.toHaveProperty("answer_text");
  });
});
