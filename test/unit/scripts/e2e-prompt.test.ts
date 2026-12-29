import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../../helpers/tmp.ts";

const SENTINEL = "PROMPT-SENTINEL-7f3";

async function load() {
  const mod = await import("../../../scripts/e2e/prompt.ts").catch(() => null);
  expect(mod?.sendPrompt).toBeDefined();
  if (!mod) throw new Error("no module");
  return mod.sendPrompt;
}

function setup() {
  const root = tempDir("e2e-prompt-");
  const home = join(root, "home");
  const work = join(root, "work");
  mkdirSync(home, { recursive: true });
  mkdirSync(work, { recursive: true });
  const trial = {
    run_id: "r",
    home,
    work,
    fixture: { repo: "a", tag: "b", sha: "c" },
    phase1: null,
    phase2: null,
  };
  const calls: { argv: string[]; opts: unknown }[] = [];
  const mk =
    (over: Record<string, unknown> = {}) =>
    async (argv: string[], opts?: unknown) => {
      calls.push({ argv, opts });
      return { exit: 0, stdout: "OUT", stderr: "ERR", seconds: 3, ...over };
    };
  return { trial, calls, mk, home, work };
}

describe("sendPrompt", () => {
  test("calls run once with the argv and opts, returns the result", async () => {
    const sendPrompt = await load();
    const s = setup();
    const r = await sendPrompt({ trial: s.trial, prompt: SENTINEL, limit_s: 30 }, s.mk());
    expect(s.calls).toEqual([
      {
        argv: ["env", `HOME=${s.home}`, "claude", "-p", SENTINEL, "--output-format", "json"],
        opts: { cwd: s.work, timeout_s: 30 },
      },
    ]);
    expect(r).toEqual({
      exit: 0,
      seconds: 3,
      timed_out: false,
      tokens: null,
      log_path: join(s.work, ".fixture-logs", "prompt.log"),
    });
  });

  test("timed_out follows the result", async () => {
    const sendPrompt = await load();
    const s = setup();
    const r = await sendPrompt(
      { trial: s.trial, prompt: "x", limit_s: 1 },
      s.mk({ timed_out: true }),
    );
    expect(r.timed_out).toBe(true);
  });

  test("log has the header, output and exit, without the prompt", async () => {
    const sendPrompt = await load();
    const s = setup();
    const r = await sendPrompt({ trial: s.trial, prompt: SENTINEL, limit_s: 5 }, s.mk({ exit: 2 }));
    const text = readFileSync(r.log_path, "utf8");
    const lines = text.split("\n");
    expect(lines[0]).toBe(`$ env HOME=${s.home} claude -p`);
    expect(text).toContain("OUT");
    expect(text).toContain("ERR");
    expect(text).toContain("[exit 2]");
    expect(text).not.toContain(SENTINEL);
    expect(r.exit).toBe(2);
  });

  test("bad limit and empty prompt throw before run", async () => {
    const sendPrompt = await load();
    const s = setup();
    const limits = JSON.parse('[0, -1, 1.5, "5"]');
    for (const limit_s of limits) {
      await expect(sendPrompt({ trial: s.trial, prompt: "x", limit_s }, s.mk())).rejects.toThrow(
        "bad limit",
      );
    }
    await expect(sendPrompt({ trial: s.trial, prompt: "", limit_s: 5 }, s.mk())).rejects.toThrow(
      "empty prompt",
    );
    expect(s.calls).toHaveLength(0);
  });

  test("a throwing run propagates and writes no log", async () => {
    const sendPrompt = await load();
    const s = setup();
    const run = async () => {
      throw new Error("boom");
    };
    await expect(sendPrompt({ trial: s.trial, prompt: "x", limit_s: 5 }, run)).rejects.toThrow(
      "boom",
    );
    expect(existsSync(join(s.work, ".fixture-logs", "prompt.log"))).toBe(false);
  });
});
