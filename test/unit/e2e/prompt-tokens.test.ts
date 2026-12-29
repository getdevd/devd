import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { FixtureManifest, Run, RunResult } from "../../../scripts/e2e/fixture.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SHA = "f10dee89ced5956b73c1cdc416d6bc0fd54d63b7";
const RUN_ID = "33333333-3333-4333-8333-333333333333";
const GOOD = '{"usage":{"input_tokens":120,"output_tokens":45}}';
const UNIQUE = "UNIQUE-PROMPT-9c1e";
const a = "a".repeat(64);
const manifest: FixtureManifest = {
  repo: "a/b",
  tag: "v1",
  sha: SHA,
  install: ["fx-install"],
  test: ["fx-test"],
  limit_s: 10,
};

async function loadSend() {
  const mod = await import("../../../scripts/e2e/prompt.ts").catch(() => null);
  expect(mod?.sendPrompt).toBeDefined();
  if (!mod) throw new Error("no module");
  return mod.sendPrompt;
}

function trialIn() {
  const root = tempDir("prompt-tokens-");
  const home = join(root, "home");
  const work = join(root, "work");
  mkdirSync(home, { recursive: true });
  mkdirSync(work, { recursive: true });
  return {
    home,
    work,
    trial: {
      run_id: "r",
      home,
      work,
      fixture: { repo: "a", tag: "b", sha: "c" },
      phase1: null,
      phase2: null,
    },
  };
}

async function tokensFor(stdout: string, over: Partial<RunResult> = {}) {
  const sendPrompt = await loadSend();
  const t = trialIn();
  const run: Run = async () => ({ exit: 0, stdout, stderr: "", seconds: 1, ...over });
  return sendPrompt({ trial: t.trial, prompt: "p", limit_s: 5 }, run);
}

const usage = (i: unknown, o: unknown) =>
  JSON.stringify({ usage: { input_tokens: i, output_tokens: o } });

describe("prompt token use", () => {
  test("reads input and output tokens from the JSON", async () => {
    expect((await tokensFor(GOOD)).tokens).toEqual({ input: 120, output: 45 });
  });

  test("stdout that is not a usable object gives null", async () => {
    for (const out of ["plain text", "", "[1,2]", "null", "42", '{"usage":{"input_t', '{"x":1}']) {
      expect((await tokensFor(out)).tokens).toBeNull();
    }
  });

  test("a bad field on either side gives null", async () => {
    const bads: unknown[] = [undefined, "7", -1, 1.5];
    for (const bad of bads) {
      expect((await tokensFor(usage(bad, 5))).tokens).toBeNull();
      expect((await tokensFor(usage(5, bad))).tokens).toBeNull();
    }
  });

  test("the argv asks for JSON output", async () => {
    const sendPrompt = await loadSend();
    const t = trialIn();
    const argvs: string[][] = [];
    const run: Run = async (argv) => {
      argvs.push(argv);
      return { exit: 0, stdout: "", stderr: "", seconds: 1 };
    };
    await sendPrompt({ trial: t.trial, prompt: UNIQUE, limit_s: 5, claude: "claude" }, run);
    expect(argvs).toEqual([
      ["env", `HOME=${t.home}`, "claude", "-p", UNIQUE, "--output-format", "json"],
    ]);
  });

  test("a timed-out prompt with partial stdout gives null", async () => {
    const r = await tokensFor('{"usage":{"input_tokens":1', { exit: 124, timed_out: true });
    expect(r.tokens).toBeNull();
    expect(r.timed_out).toBe(true);
  });

  test("the log holds stdout exactly and the prompt is not written", async () => {
    const sendPrompt = await loadSend();
    const t = trialIn();
    const run: Run = async () => ({ exit: 0, stdout: GOOD, stderr: "", seconds: 1 });
    const r = await sendPrompt({ trial: t.trial, prompt: UNIQUE, limit_s: 5 }, run);
    const log = readFileSync(r.log_path, "utf8");
    expect(log).toContain(`\n${GOOD}\n`);
    expect(log).not.toContain(UNIQUE);
  });
});

describe("runTrial prompt tokens", () => {
  async function trialReport(stdout: string) {
    const mod = await import("../../../scripts/e2e/orchestrate.ts").catch(() => null);
    expect(mod?.runTrial).toBeDefined();
    if (!mod) throw new Error("no module");
    const root = tempDir("prompt-tokens-orch-");
    const reportPath = join(root, "report.json");
    const run: Run = async (argv) => {
      const ok = { exit: 0, stdout: "", stderr: "", seconds: 1 };
      if (argv[0] === "git" && argv[1] === "rev-parse") return { ...ok, stdout: `${SHA}\n` };
      if (argv.includes("-p")) return { ...ok, stdout };
      return ok;
    };
    await mod.runTrial(
      {
        manifest,
        root,
        runId: RUN_ID,
        prompt: UNIQUE,
        limit_s: 33,
        check: "/abs/check.ts",
        provenance: { binary_sha256: a, installer_sha256: a, plugin_sha256: a, machine: "m" },
        reportPath,
      },
      run,
    );
    return readFileSync(reportPath, "utf8");
  }

  test("the report has tokens and exactly the four prompt keys", async () => {
    const text = await trialReport(GOOD);
    const rep = JSON.parse(text);
    expect(rep.prompt.tokens).toEqual({ input: 120, output: 45 });
    expect(Object.keys(rep.prompt).sort()).toEqual(["exit", "seconds", "timed_out", "tokens"]);
    expect(text).not.toContain(UNIQUE);
  });

  test("plain-text stdout gives null tokens in the report", async () => {
    expect(JSON.parse(await trialReport("hello")).prompt.tokens).toBeNull();
  });
});
