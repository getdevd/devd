import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { doctorCommand } from "../../../src/cli/doctor.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok } from "../../../src/core/result.ts";
import type { Reviewer, ReviewerFactory } from "../../../src/gates/review/reviewer.ts";
import { writeClaudePlugins } from "../../helpers/plugin.ts";
import { fakeProbe, TEST_VERSION, whichAll } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

type Made = { tool: string; model: string };

/** Runs `devd doctor` on fakes; the reviewer factory records each reviewer and each call. */
async function doctor(config: unknown, args: string[], mode: "ok" | "refuse" = "ok") {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeClaudePlugins(home);
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  let out = "";
  const made: Made[] = [];
  const calls: { prompt: string; timeoutMs: number | undefined }[] = [];
  const reviewer: ReviewerFactory = (d) => {
    made.push({ tool: d.tool, model: d.model });
    const r: Reviewer = {
      model: d.model,
      readsCheckout: false,
      async review(prompt, options) {
        calls.push({ prompt, timeoutMs: options?.timeoutMs });
        return mode === "ok"
          ? ok({ message: "ok", usage: null })
          : err({
              kind: "process-failed",
              detail: "HTTP 400 model_not_found",
              usage: null,
            });
      },
    };
    return r;
  };
  const never = () => {
    throw new Error("not available");
  };
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { HOME: home, PATH: "/usr/bin" },
    cwd: home,
    out: (t) => {
      out += t;
    },
    err: () => {},
    which: (c) => (c === "devd" ? "/usr/bin/devd" : whichAll(c)),
    tracker: never,
    reviewer,
    verifyResults: never,
    runner: never,
    codeHost: never,
    git: never,
    readStdin: async () => "",
    probe: fakeProbe(),
    version: TEST_VERSION,
    exec: async () => {
      throw new Error("doctor started a process");
    },
  };
  const code = await doctorCommand(args, deps);
  return { code, out, made, calls };
}

const CODEX = { review_tool: "codex", review_model: "probe-model-a" };

describe("devd doctor --review-model", () => {
  test("plain doctor, with or without --json, makes no model request", async () => {
    for (const args of [[], ["--json"]]) {
      const r = await doctor(CODEX, args);
      expect(r.made).toEqual([]);
      expect(r.calls).toEqual([]);
      expect(r.out).not.toContain("review_model_probe");
      expect(r.out).not.toContain("review model");
    }
  });

  test("the flag makes one 60 s request to the first spec reviewer and reports it", async () => {
    const r = await doctor(CODEX, ["--review-model", "--json"]);
    expect(r.made).toEqual([{ tool: "codex", model: "probe-model-a" }]);
    expect(r.calls.map((c) => c.timeoutMs)).toEqual([60_000]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).review_model_probe).toMatchObject({
      tool: "codex",
      model: "probe-model-a",
      ok: true,
    });
    const text = await doctor(CODEX, ["--review-model"]);
    expect(text.out).toContain("ok   review model codex:probe-model-a\n");
  });

  test("a setting with no model is reported as latest", async () => {
    const r = await doctor({ review_tool: "codex" }, ["--review-model", "--json"]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).review_model_probe.model).toBe("latest");
  });

  test("a refused route fails the report with the provider's text", async () => {
    const text = await doctor(CODEX, ["--review-model"], "refuse");
    expect(text.code).toBe(1);
    const line = text.out
      .split("\n")
      .find((l) => l.startsWith("FAIL review model codex:probe-model-a"));
    expect(line).toContain("model_not_found");
    const json = await doctor(CODEX, ["--review-model", "--json"], "refuse");
    expect(json.code).toBe(1);
    const parsed = JSON.parse(json.out);
    expect(parsed.ok).toBe(false);
    expect(parsed.review_model_probe.ok).toBe(false);
    expect(parsed.review_model_probe.result).toContain("model_not_found");
    expect(text.calls.length + json.calls.length).toBe(2);
  });

  test("vertex and openrouter slots are not probed and make no call", async () => {
    for (const tool of ["openrouter", "vertex"]) {
      const r = await doctor({ reviewers: { spec: [{ tool, model: "probe-model-b" }] } }, [
        "--review-model",
        "--json",
      ]);
      // The missing reviewer credential may fail doctor; the probe is a separate field.
      expect(r.out).toContain("review_model_probe");
      expect(JSON.parse(r.out).review_model_probe.result).toStartWith(`not probed: ${tool}`);
      expect(r.made).toEqual([]);
    }
  });
});
