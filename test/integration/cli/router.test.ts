import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { COMMANDS, main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { exec, PKG_VERSION, REPO_ROOT } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** The longest one run of the real entry point may take. */
const CHILD_MS = 30_000;

async function cli(argv: readonly string[], env: Record<string, string> = {}) {
  let out = "";
  let err = "";
  const deps: CliDeps = {
    clock: new FakeClock(),
    env,
    cwd: "/nonexistent",
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    which: () => null,
    tracker: () => {
      throw new Error("the router tests never reach a tracker");
    },
    reviewer: () => {
      throw new Error("the router tests never reach a reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("these tests never start a session");
    },
    git: gitRunner,
    codeHost: () => {
      throw new Error("these tests never ship");
    },
    readStdin: async () => "",
  };
  return { code: await main(argv, deps), out, err };
}

describe("command router", () => {
  test("--version prints the package version", async () => {
    const res = await cli(["--version"]);
    expect(res.code).toBe(0);
    expect(res.err).toBe("");
    expect(res.out).toMatch(
      new RegExp(`^${PKG_VERSION.replaceAll(".", "\\.")}\\nbuilt: \\d{4}-\\d{2}-\\d{2}\\n$`),
    );
  });

  test("no command prints usage and exits 2; an unknown command exits 2", async () => {
    expect((await cli([])).code).toBe(2);
    const unknown = await cli(["frobnicate"]);
    expect(unknown.code).toBe(2);
    expect(unknown.err).toContain('unknown command "frobnicate"');
  });

  test.each([{ argv: ["release-exec", "1.2.3"] }])(
    "the removed command $argv is an unknown command: exit 2 with usage that does not name it",
    async ({ argv }) => {
      const res = await cli(argv);
      expect(res.code).toBe(2);
      expect(res.err).toStartWith(`devd: unknown command "${argv[0]}"\nusage: devd <command>`);
      expect(res.err).not.toContain("release-exec ");
    },
  );

  test.each(["toString", "constructor", "__proto__", "hasOwnProperty"])(
    "the real entry point treats the object key %p as an unknown command: exit 2 with usage",
    async (name) => {
      const res = await exec({
        cmd: process.execPath,
        args: [join(REPO_ROOT, "src/cli/main.ts"), name],
        purpose: "test: run the devd entry point",
        timeoutMs: CHILD_MS,
        cwd: REPO_ROOT,
        env: childEnv(tempDir()),
      });
      expect({ code: res.exitCode, out: res.stdout }).toEqual({ code: 2, out: "" });
      expect(res.stderr).toStartWith(`devd: unknown command "${name}"\nusage: devd <command>`);
    },
    CHILD_MS + 10_000,
  );

  test("hook accepts a known event and exits 0 without output", async () => {
    expect(await cli(["hook", "PreToolUse"])).toEqual({ code: 0, out: "", err: "" });
  });

  test("hook refuses an unknown or missing event with exit 2", async () => {
    expect((await cli(["hook", "Bogus"])).code).toBe(2);
    expect((await cli(["hook"])).code).toBe(2);
  });

  test("doctor and metrics refuse unknown flags with exit 2", async () => {
    expect((await cli(["doctor", "--jsn"])).code).toBe(2);
    expect((await cli(["metrics", "--crad", "x"])).code).toBe(2);
    expect((await cli(["doctor", "extra"])).code).toBe(2);
    expect((await cli(["metrics", "--card", ""])).code).toBe(2);
  });
});

describe("--help on a command", () => {
  test.each([
    { argv: ["verify", "--help"], usage: "usage: devd verify --card <id> --check <file>\n" },
    { argv: ["verify", "queue", "--help"], usage: "usage: devd verify queue " },
    { argv: ["review", "spec", "--help"], usage: "usage: devd review spec " },
    { argv: ["ship", "FRX-1", "--help"], usage: "usage: devd ship <card> " },
    { argv: ["pmv", "--help"], usage: "usage: devd pmv report --card <id> " },
    { argv: ["done", "--help"], usage: "usage: devd done --card <id> " },
    { argv: ["spawn", "--help"], usage: "usage: devd spawn <role> " },
  ])("$argv prints the command's own usage on stdout and exits 0", async ({ argv, usage }) => {
    const res = await cli(argv);
    expect({ code: res.code, err: res.err }).toEqual({ code: 0, err: "" });
    expect(res.out).toStartWith(usage);
    expect(res.out).not.toContain("Unknown option");
  });

  test("the help text is the usage that an unknown option prints after its error line", async () => {
    const help = await cli(["done", "--help"]);
    const bogus = await cli(["done", "--bogus"]);
    expect(bogus.code).toBe(2);
    expect(bogus.err).toBe(`devd done: Unknown option '--bogus'\n${help.out}`);
  });

  test("--help beside any other option or a second word is not a help request: exit 2, no usage on stdout", async () => {
    for (const argv of [
      ["verify", "--help", "--bogus"],
      ["verify", "--bogus", "--help"],
      ["verify", "--help=oops"],
      ["verify", "--help", "--help"],
      ["verify", "--card", "", "--help"],
      ["done", "--card", "A-1", "--help"],
      ["ship", "FRX-1", "--timeout", "oops", "--help"],
      ["ship", "FRX-1", "extra", "--help"],
      ["verify", "queue", "--help", "extra"],
      ["verify", "queue", "extra", "--help"],
      ["metrics", "timeline", "--help", "extra"],
    ]) {
      const res = await cli(argv);
      expect({ argv, code: res.code, out: res.out }).toEqual({ argv, code: 2, out: "" });
      expect(res.err).toStartWith(`devd ${argv[0]}`);
      expect(res.err).not.toBe("");
    }
  });

  test("a session's verify --help --bogus records one failure", async () => {
    const home = tempDir();
    mkdirSync(join(home, ".devd"));
    writeFileSync(
      join(home, ".devd", "config.json"),
      JSON.stringify({ claude_model: "claude-opus-5-5" }),
    );
    const res = await cli(["verify", "--help", "--bogus"], { HOME: home, DEVD_SESSION_ID: "s-1" });
    expect(res.code).toBe(2);
    const opened = Store.open(join(home, ".devd", "devd.db"), new FakeClock());
    if (!opened.ok) throw new Error(opened.error.kind);
    try {
      const lines = opened.value.eventsOfKind("command.failed").map((e) => String(e.data.line));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toStartWith("devd verify: Unknown option '--");
    } finally {
      opened.value.close();
    }
  });

  test("a command that prints no usage of its own gets its lines of the command list", async () => {
    for (const argv of [
      ["metrics", "--help"],
      ["metrics", "timeline", "--help"],
      ["doctor", "--help"],
    ]) {
      const res = await cli(argv);
      expect({ argv, code: res.code, err: res.err }).toEqual({ argv, code: 0, err: "" });
      expect(res.out).toStartWith(`usage: devd <command> [options]\n  ${argv[0]} `);
    }
  });

  test("no command answers --help with exit 0 and nothing on stdout", async () => {
    for (const name of COMMANDS.keys()) {
      if (name === "doctor") continue; // covered above; a plain run reads the machine
      const res = await cli([name, "--help"]);
      if (res.code === 0) expect({ name, out: res.out }).not.toEqual({ name, out: "" });
    }
  });

  test("decision add '--help' is refused as a flag: exit 2, usage, and no file written", async () => {
    const home = tempDir();
    const res = await cli(["decision", "add", "--help"], { HOME: home });
    expect(res.code).toBe(2);
    expect(res.err).toStartWith("devd decision: usage:");
    expect(res.out).toBe("");
    expect(existsSync(join(home, ".devd", "decisions.md"))).toBe(false);
  });

  test("another unknown option and an unknown command keep their errors", async () => {
    const bogus = await cli(["verify", "--bogus"]);
    expect(bogus.code).toBe(2);
    expect(bogus.err).toStartWith("devd verify: Unknown option '--bogus'");
    expect(bogus.out).toBe("");
    const unknown = await cli(["frobnicate", "--help"]);
    expect(unknown.code).toBe(2);
    expect(unknown.err).toStartWith('devd: unknown command "frobnicate"');
  });

  test("a session's verify --help records no command event; verify --bogus records one failure", async () => {
    const home = tempDir();
    mkdirSync(join(home, ".devd"));
    writeFileSync(
      join(home, ".devd", "config.json"),
      JSON.stringify({ claude_model: "claude-opus-5-5" }),
    );
    const env = { HOME: home, DEVD_SESSION_ID: "s-1" };
    const events = () => {
      const opened = Store.open(join(home, ".devd", "devd.db"), new FakeClock());
      if (!opened.ok) throw new Error(opened.error.kind);
      try {
        return opened.value.eventsOfKind("command.failed", "command.ok").map((e) => e.data.line);
      } finally {
        opened.value.close();
      }
    };
    expect((await cli(["verify", "--help"], env)).code).toBe(0);
    expect(events()).toEqual([]);
    expect((await cli(["verify", "--bogus"], env)).code).toBe(2);
    expect(events()).toEqual(["devd verify: Unknown option '--bogus'"]);
  });
});
