import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { doctorCommand } from "../../../src/cli/doctor.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { writeClaudePlugins } from "../../helpers/plugin.ts";
import { fakeProbe, TEST_VERSION, whichAll } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** Runs `devd doctor` on fakes where the tools in `missing` are not on PATH. */
async function doctor(opts: { config?: unknown; missing: string[]; args?: string[] }) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeClaudePlugins(home);
  if (opts.config !== undefined)
    writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(opts.config));
  let out = "";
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
    which: (c) => (c === "devd" ? "/usr/bin/devd" : opts.missing.includes(c) ? null : whichAll(c)),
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
  const code = await doctorCommand(opts.args ?? [], deps);
  return { code, out };
}

const FULL_TEXT = [
  "devd 9.9.9",
  "ok   devd on PATH",
  "ok   git found",
  "ok   gh found",
  "ok   claude found",
  "ok   codex found",
  "ok   shellcheck found",
  "ok   gitleaks found",
  "ok   claude login (claude.ai)",
  "note write boundary: Edit and Write path deny only (the Bash sandbox check did not pass)",
  "ok   sandbox host: bwrap, socat, srt and user namespaces",
  "ok   linger: Linger=yes",
  "ok   devd binary on the session PATH is 9.9.9",
  "suggested slots: 2",
  "ok   GCE: not set up",
  "ok   Tailscale: not set up",
  "ok   plugin: not set up",
  "",
].join("\n");
const FULL_JSON =
  '{"ok":true,"version":"9.9.9","binary_on_path":true,"tools":{"git":"found","gh":"found","claude":"found","codex":"found","shellcheck":"found","gitleaks":"found"},"required_tools":["git","gh","claude","codex","shellcheck","gitleaks"],"tool_failures":[],"claude_login":"found","write_boundary":"path-deny-only","sandbox_host":{"ok":true},"linger":"ok","devd_binary":"ok","hooks_loaded":"ok","cores":8,"suggested_slots":2,"projects":{},"not_set_up":["GCE","Tailscale","plugin"],"no_provider":[]}\n';

describe("devd doctor: codex", () => {
  const claudeConfigs: unknown[] = [undefined, { review_tool: "claude" }];

  test("a missing codex is a note when the review tool is claude", async () => {
    for (const config of claudeConfigs) {
      const text = await doctor({ config, missing: ["codex"] });
      expect(text.code).toBe(0);
      expect(text.out).not.toContain("codex");
      const json = await doctor({ config, missing: ["codex"], args: ["--json"] });
      expect(json.out).toContain('"ok":true');
      expect(json.out).toContain('"codex":"missing"');
    }
  });

  test("a missing codex fails when review_tool is codex", async () => {
    const config = { review_tool: "codex" };
    const text = await doctor({ config, missing: ["codex"] });
    expect(text.code).toBe(1);
    expect(text.out).toContain("FAIL codex missing\n");
    const json = await doctor({ config, missing: ["codex"], args: ["--json"] });
    expect(json.out).toContain('"ok":false');
  });

  test("with every tool found only required_tools depends on review_tool", async () => {
    for (const config of [undefined, { review_tool: "codex" }]) {
      const res = await doctor({ config, missing: [], args: ["--json"] });
      const json =
        config === undefined
          ? FULL_JSON.replace('"codex","shellcheck"', '"shellcheck"')
          : FULL_JSON;
      expect(res).toEqual({ code: 0, out: json });
      const text = await doctor({ config, missing: [] });
      const lines = config === undefined ? FULL_TEXT.replace("ok   codex found\n", "") : FULL_TEXT;
      expect(text).toEqual({ code: 0, out: lines });
    }
  });

  test("a missing fallback codex is a note and a missing first codex is an error", async () => {
    const fallback = { reviewers: { default: [{ tool: "claude" }, { tool: "codex" }] } };
    const note = await doctor({ config: fallback, missing: ["codex"] });
    expect(note.code).toBe(0);
    expect(note.out).not.toContain("codex");
    const first = { reviewers: { spec: [{ tool: "codex" }, { tool: "claude" }] } };
    const bad = await doctor({ config: first, missing: ["codex"] });
    expect(bad.code).toBe(1);
    expect(bad.out).toContain("FAIL codex missing\n");
  });

  test("a missing git, gh or claude fails when review_tool is claude", async () => {
    for (const name of ["git", "gh", "claude"]) {
      const config = { review_tool: "claude" };
      const text = await doctor({ config, missing: [name] });
      expect(text.code).toBe(1);
      expect(text.out).toContain(`FAIL ${name} missing\n`);
      const json = await doctor({ config, missing: [name], args: ["--json"] });
      expect(json.out).toContain('"ok":false');
    }
  });

  test("with codex missing only tools.codex differs from the full report", async () => {
    const res = await doctor({ missing: ["codex"], args: ["--json"] });
    expect(res.out).toBe(
      FULL_JSON.replace('"codex":"found"', '"codex":"missing"').replace(
        '"codex","shellcheck","gitleaks"],',
        '"shellcheck","gitleaks"],',
      ),
    );
  });
});
