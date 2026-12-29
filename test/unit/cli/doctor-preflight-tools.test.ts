import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { doctorCommand } from "../../../src/cli/doctor.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { preflight } from "../../../src/sessions/preflight.ts";
import { writeClaudePlugins } from "../../helpers/plugin.ts";
import { fakeProbe, TEST_VERSION, whichAll } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

const Report = z.object({
  required_tools: z.array(z.string()),
  tool_failures: z.array(z.object({ check: z.string() })),
});

const noCodex = (c: string) => (c === "codex" ? null : whichAll(c));

/** Doctor and Engineer preflight on the same home, config and PATH, with no codex on PATH. */
async function both(config: unknown) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeClaudePlugins(home);
  if (config !== undefined)
    writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const env = { HOME: home, PATH: "/usr/bin" };
  let out = "";
  const never = () => {
    throw new Error("not available");
  };
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env,
    cwd: home,
    out: (t) => {
      out += t;
    },
    err: () => {},
    which: (c) => (c === "devd" ? "/usr/bin/devd" : noCodex(c)),
    tracker: never,
    reviewer: never,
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
  const code = await doctorCommand(["--json"], deps);
  const parsed = Report.safeParse(JSON.parse(out));
  // A base without the new fields fails here by assertion, not by a parse error.
  expect(parsed.success).toBe(true);
  const report = parsed.success ? parsed.data : { required_tools: [], tool_failures: [] };
  const failures = await preflight(
    join(home, "no-repo"),
    home,
    {
      clock: new FakeClock(0),
      logger: new MemoryLogger(new FakeClock(0)),
      env,
      which: noCodex,
      probe: fakeProbe(),
    },
    "engineer",
  );
  const toolChecks = failures.map((f) => f.check).filter((c) => c.startsWith("tool:"));
  return { code, report, toolChecks };
}

describe("required tools: doctor and preflight agree", () => {
  test("a claude reviewer does not need codex", async () => {
    const r = await both({ review_tool: "claude" });
    expect(r.code).toBe(0);
    expect(r.report.required_tools).not.toContain("codex");
    expect(r.toolChecks).toEqual([]);
  });

  test("a codex reviewer needs codex, with the same check name", async () => {
    const r = await both({ review_tool: "codex" });
    expect(r.code).toBe(1);
    expect(r.report.required_tools).toContain("codex");
    expect(r.report.tool_failures.map((f) => f.check)).toEqual(["tool:codex"]);
    expect(r.toolChecks).toEqual(["tool:codex"]);
  });

  test("no reviewer set gives the same result in both", async () => {
    const r = await both(undefined);
    expect(r.code).toBe(0);
    expect(r.report.tool_failures.map((f) => f.check)).toEqual(r.toolChecks);
    expect(r.toolChecks).toEqual([]);
  });
});
