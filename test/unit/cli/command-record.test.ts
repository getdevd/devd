import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { ran, SequencedTransport } from "../../helpers/fake-transport.ts";
import { markCheckout, tempDir } from "../../helpers/tmp.ts";

const SESSION = "00000000-0000-4000-8000-0000000000e1";

/** Loads the recorder inside the test, so a base without it fails by assertion. */
async function record() {
  const mod = await import("../../../src/cli/command-record.ts").catch(() => null);
  expect(mod?.watchErr).toBeDefined();
  if (mod === null) throw new Error("no module");
  return mod;
}

async function world(
  env: Record<string, string>,
  config: Record<string, unknown> = {},
  reply = ran(0, '{"ok":true,"value":{"id":1}}\n'),
  extra: Partial<CliDeps> = {},
) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const { main } = await import("../../../src/cli/router.ts");
  const real: string[] = [];
  const transport = new SequencedTransport([reply]);
  const deps = (): CliDeps => ({
    clock: new FakeClock(1_000),
    env: { HOME: home, ...env },
    cwd: markCheckout(home),
    out: () => {},
    err: (t) => {
      real.push(t);
    },
    which: () => null,
    tracker: () => {
      throw new Error("no tracker");
    },
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("no runner");
    },
    git: gitRunner,
    codeHost: () => {
      throw new Error("no code host");
    },
    readStdin: async () => "",
    transport,
    verifyCard: async () => ({ result: null, error: null }),
    ...extra,
  });
  const events = (kind: string) => {
    const opened = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1_000));
    if (!opened.ok) throw new Error(opened.error.kind);
    try {
      return opened.value.eventsOfKind(kind);
    } finally {
      opened.value.close();
    }
  };
  return {
    home,
    real,
    transport,
    deps,
    run: (argv: string[]) => main(argv, deps()),
    events,
  };
}

describe("watchErr", () => {
  test("finds the first non-blank line after a blank write, in two writes, with digits as #", async () => {
    const { watchErr } = await record();
    const seen: string[] = [];
    const w = watchErr((t) => seen.push(t));
    w.err("\n  \n");
    w.err("timeout after 30");
    w.err("0 s\nsecond line\n");
    expect(w.line()).toBe("timeout after ### s");
    expect(seen).toEqual(["\n  \n", "timeout after 30", "0 s\nsecond line\n"]);
  });

  test("cuts the line to 200 characters and gives empty text for no output", async () => {
    const { watchErr } = await record();
    const w = watchErr(() => {});
    expect(w.line()).toBe("");
    w.err(`${"x".repeat(500)}\n`);
    expect(w.line()).toBe("x".repeat(200));
  });
});

describe("recording a gate command", () => {
  test("a failed verify records one command.failed with the first error line", async () => {
    const w = await world({ DEVD_SESSION_ID: SESSION, DEVD_CARD: "A-1" });
    const code = await w.run(["verify"]);
    expect(code).not.toBe(0);
    const failed = w.events("command.failed");
    expect(failed).toHaveLength(1);
    const d = failed[0]?.data;
    expect(d?.session).toBe(SESSION);
    expect(d?.card).toBe("A-1");
    expect(d?.command).toBe("verify");
    expect(d?.exit).toBe(code);
    expect(d?.key).toBe("A-1|verify");
    expect(d?.line).toBe(
      String(
        w.real
          .join("")
          .split("\n")
          .find((l) => l.trim() !== ""),
      )
        .replace(/\d/g, "#")
        .slice(0, 200),
    );
    expect(String(d?.line).length).toBeGreaterThan(0);
    expect(w.events("command.ok")).toEqual([]);
  });

  test("without DEVD_CARD the card is null", async () => {
    const w = await world({ DEVD_SESSION_ID: SESSION });
    await w.run(["verify"]);
    expect(w.events("command.failed")[0]?.data.card).toBeNull();
  });

  test("without DEVD_SESSION_ID, or for another command, nothing is recorded", async () => {
    const w = await world({ DEVD_CARD: "A-1" });
    await w.run(["verify"]);
    const x = await world({ DEVD_SESSION_ID: SESSION, DEVD_CARD: "A-1" });
    await x.run(["inbox", "--bogus"]);
    expect(w.events("command.failed")).toEqual([]);
    expect(x.events("command.failed")).toEqual([]);
    expect(x.events("command.ok")).toEqual([]);
  });

  test("on a worker the event goes through the appendEvent op, not the local store", async () => {
    const w = await world(
      { DEVD_SESSION_ID: SESSION, DEVD_CARD: "A-1" },
      { hq: { host: "hq.net", user: "dev", key: "/keys/id" } },
    );
    const code = await w.run(["verify"]);
    expect(code).not.toBe(0);
    expect(JSON.stringify(w.transport.calls)).toContain("appendEvent");
    expect(JSON.stringify(w.transport.calls)).toContain("command.failed");
    expect(w.events("command.failed")).toEqual([]);
  });

  test("a failed worker op prints one warning and keeps the exit code", async () => {
    const plain = await world({ DEVD_CARD: "A-1" });
    const base = await plain.run(["verify"]);
    const w = await world(
      { DEVD_SESSION_ID: SESSION, DEVD_CARD: "A-1" },
      { hq: { host: "hq.net", user: "dev", key: "/keys/id" } },
      ran(1, "", "boom"),
    );
    const code = await w.run(["verify"]);
    expect(code).toBe(base);
    expect(w.real.filter((t) => t.includes("could not record"))).toHaveLength(1);
  });

  test("a failed local write prints one warning and keeps the exit code", async () => {
    const plain = await world({ DEVD_CARD: "A-1" });
    const base = await plain.run(["verify"]);
    const w = await world(
      { DEVD_SESSION_ID: SESSION, DEVD_CARD: "A-1" },
      { db_path: "/proc/nope/x.db" },
    );
    const code = await w.run(["verify"]);
    expect(code).toBe(base);
    expect(w.real.filter((t) => t.includes("could not record"))).toHaveLength(1);
  });
});

describe("recordCommand", () => {
  test("an exit of 0 records command.ok with the same key", async () => {
    const { recordCommand } = await record();
    const w = await world({ DEVD_SESSION_ID: SESSION, DEVD_CARD: "A-1" });
    await recordCommand(w.deps(), "verify", 0, "");
    const ok = w.events("command.ok");
    expect(ok).toHaveLength(1);
    expect(ok[0]?.data).toEqual({
      session: SESSION,
      card: "A-1",
      command: "verify",
      key: "A-1|verify",
    });
    expect(w.events("command.failed")).toEqual([]);
  });
});

describe("recording edge cases", () => {
  test("a successful gate command run through main records command.ok", async () => {
    const w = await world({ DEVD_SESSION_ID: SESSION, DEVD_CARD: "A-1" });
    const check = join(w.home, "check.json");
    writeFileSync(check, JSON.stringify({ no_behaviour: "a docs change" }));
    const code = await w.run(["verify", "--card", "A-1", "--check", check]);
    expect(code).toBe(0);
    expect(w.events("command.failed")).toEqual([]);
    expect(w.events("command.ok").map((e) => e.data.key)).toEqual(["A-1|verify"]);
  });

  test("a failure that writes nothing to err records an empty line", async () => {
    const { runRecorded } = await record();
    const w = await world({ DEVD_SESSION_ID: SESSION, DEVD_CARD: "A-1" });
    const code = await runRecorded("ship", ["A-1"], w.deps(), () => 3);
    expect(code).toBe(3);
    const failed = w.events("command.failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]?.data.line).toBe("");
    expect(failed[0]?.data.exit).toBe(3);
    expect(w.real).toEqual([]);
  });

  test("a reported reason is the line, before any err line, with digits as #", async () => {
    const { runRecorded } = await record();
    const w = await world({ DEVD_SESSION_ID: SESSION, DEVD_CARD: "A-1" });
    const code = await runRecorded("ship", ["A-1"], w.deps(), (d) => {
      d.err("boom\n");
      d.failure?.("refused a: b 7\nsecond line");
      d.failure?.("refused later");
      return 1;
    });
    expect(code).toBe(1);
    expect(w.events("command.failed").map((e) => e.data.line)).toEqual(["refused a: b #"]);
    expect(w.real).toEqual(["boom\n"]);
  });

  test("without a reported reason the first err line is the line", async () => {
    const { runRecorded } = await record();
    const w = await world({ DEVD_SESSION_ID: SESSION, DEVD_CARD: "A-1" });
    await runRecorded("ship", ["A-1"], w.deps(), (d) => {
      d.failure?.("  ");
      d.err("x 12\n");
      return 1;
    });
    expect(w.events("command.failed").map((e) => e.data.line)).toEqual(["x ##"]);
  });

  test("a subcommand that runs no gate records nothing", async () => {
    const { isGateCommand } = await record();
    expect(isGateCommand("review", ["--card", "A-1"])).toBe(true);
    expect(isGateCommand("verify", ["--card", "A-1", "--check", "c"])).toBe(true);
    expect(isGateCommand("ship", ["A-1", "--follow"])).toBe(true);
    expect(isGateCommand("done", ["--card", "A-1"])).toBe(true);
    expect(isGateCommand("pmv", ["--card", "A-1"])).toBe(true);
    const none: [string, string[]][] = [
      ["review", ["report", "--card", "A-1"]],
      ["review", ["reply", "--card", "A-1"]],
      ["review", ["spec", "f.md"]],
      ["review", ["raise-cap", "A-1"]],
      ["verify", ["queue"]],
      ["verify", ["--reset", "A-1"]],
      ["verify", ["--request-reset", "A-1"]],
      ["pmv", ["waive", "--card", "A-1"]],
      ["inbox", []],
    ];
    for (const [name, args] of none) expect(isGateCommand(name, args)).toBe(false);
  });

  test("blank output of any length does not hide a later error line", async () => {
    const { watchErr } = await record();
    const w = watchErr(() => {});
    for (let i = 0; i < 3000; i++) w.err("   \n");
    w.err("real error 5\n");
    expect(w.line()).toBe("real error #");
  });

  test("a non-blank character after a very long run of spaces still counts", async () => {
    const { watchErr } = await record();
    const w = watchErr(() => {});
    w.err(" ".repeat(10_000));
    w.err("x 7");
    expect(w.line()).toBe(`${" ".repeat(200)}`);
    const v = watchErr(() => {});
    v.err(" ".repeat(10_000));
    v.err("x");
    expect(v.line()).not.toBe("");
  });

  test("the line keeps its own leading and trailing space", async () => {
    const { watchErr } = await record();
    const w = watchErr(() => {});
    w.err("  indented 1  \n");
    expect(w.line()).toBe("  indented #  ");
  });
});

describe("progress and warning lines are not the recorded line", () => {
  test("a notice before the failure is printed but not recorded", async () => {
    const { runRecorded } = await record();
    const { noticeOf } = await import("../../../src/cli/deps.ts");
    const w = await world({ DEVD_SESSION_ID: SESSION, DEVD_CARD: "A-1" });
    const code = await runRecorded("verify", ["--card", "A-1"], w.deps(), (d) => {
      noticeOf(d)("progress 1\n");
      d.err("real failure 2\n");
      return 1;
    });
    expect(code).toBe(1);
    expect(w.events("command.failed").map((e) => e.data.line)).toEqual(["real failure #"]);
    expect(w.real).toEqual(["progress 1\n", "real failure 2\n"]);
  });

  test("a verify that waited for the gate and then failed records the failure line", async () => {
    const waiting = "devd verify: waiting for the gate held by MOX-1 (pid 42, 3s)\n";
    const w = await world({ DEVD_SESSION_ID: SESSION, DEVD_CARD: "A-1" }, {}, undefined, {
      verifyCard: async (_input, vdeps) => {
        vdeps.notice(waiting);
        return {
          result: null,
          error: { kind: "tests-failed", detail: "1 failed", output: "" },
        };
      },
    });
    const check = join(w.home, "check.json");
    writeFileSync(check, JSON.stringify({ no_behaviour: "a docs change" }));
    const code = await w.run(["verify", "--card", "A-1", "--check", check]);
    expect(code).not.toBe(0);
    const lines = w.events("command.failed").map((e) => String(e.data.line));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toStartWith("devd verify: A-#: tests-failed");
    const printed = w.real.join("");
    expect(printed.indexOf(waiting)).toBeGreaterThanOrEqual(0);
    expect(printed.indexOf(waiting)).toBeLessThan(printed.indexOf("tests-failed"));
  });
});

describe("the shared HQ warnings are notices", () => {
  test("a failed HQ event write and a card-move warning go to notice, not err", async () => {
    const { eventsOf, hqStagesOf } = await import("../../../src/cli/ledger-of.ts");
    const w = await world(
      { DEVD_SESSION_ID: SESSION, DEVD_CARD: "A-1" },
      { hq: { host: "hq.net", user: "dev", key: "/keys/id" } },
      ran(1, "", "boom"),
    );
    const notices: string[] = [];
    const deps = { ...w.deps(), notice: (t: string) => notices.push(t) };
    const opened = Store.open(join(w.home, ".devd", "devd.db"), new FakeClock(1_000));
    if (!opened.ok) throw new Error(opened.error.kind);
    try {
      await eventsOf(deps, opened.value).append("verify.attempt", { card: "A-1" });
    } finally {
      opened.value.close();
    }
    hqStagesOf(deps)?.warn("move warning 3\n");
    expect(notices.join("")).toContain("could not record verify.attempt on HQ");
    expect(notices.join("")).toContain("move warning 3");
    expect(w.real).toEqual([]);
  });
});

describe("the start record", () => {
  test("a gate command run by a session writes one command.started before its result", async () => {
    const w = await world({ DEVD_SESSION_ID: SESSION, DEVD_CARD: "A-1" });
    await w.run(["verify"]);
    const started = w.events("command.started");
    expect(started).toHaveLength(1);
    expect(started[0]?.data).toMatchObject({
      session: SESSION,
      card: "A-1",
      command: "verify",
      pid: process.pid,
    });
    const end = w.events("command.failed")[0];
    expect(end?.id).toBeGreaterThan(started[0]?.id ?? Infinity);
  });

  test("a command that is no gate command, or a run with no session, writes none", async () => {
    const a = await world({ DEVD_SESSION_ID: SESSION, DEVD_CARD: "A-1" });
    await a.run(["inbox", "--bogus"]);
    const b = await world({ DEVD_CARD: "A-1" });
    await b.run(["verify"]);
    expect(a.events("command.started")).toEqual([]);
    expect(b.events("command.started")).toEqual([]);
  });
});
