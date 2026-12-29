/** `devd tell --urgency` stores the urgency; a tell with no option is high; the tick may send as devd. */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { tempDir } from "../../helpers/tmp.ts";

function setup() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ claude_model: "claude-opus-5-5", projects: { P: { repo: "/p" } } }),
  );
  const dbPath = join(home, ".devd", "devd.db");
  const run = async (args: string[], over: Partial<CliDeps> = {}) => {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock: new FakeClock(5_000),
      env: { HOME: home },
      cwd: "/nonexistent",
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: () => {
        throw new Error("no tracker");
      },
      reviewer: () => {
        throw new Error("no reviewer");
      },
      codeHost: () => {
        throw new Error("no code host");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("no runner");
      },
      git: gitRunner,
      readStdin: async () => "",
      noRecover: true,
      ...over,
    };
    const code = await main(["tell", ...args], deps);
    const opened = Store.open(dbPath, new FakeClock(1));
    if (!opened.ok) throw new Error(opened.error.kind);
    const rows = opened.value.messagesOf(["em", "owner"]);
    opened.value.close();
    return { code, out, err, rows };
  };
  return { run };
}

describe("devd tell", () => {
  test("--urgency low stores low", async () => {
    const t = setup();
    const r = await t.run(["em", "status line", "--urgency", "low"]);
    expect(r.code).toBe(0);
    expect(r.rows.map((m) => [m.text, m.urgency])).toEqual([["status line", "low"]]);
  });

  test("--urgency med stores med", async () => {
    const t = setup();
    const r = await t.run(["em", "middle", "--urgency", "med"]);
    expect(r.rows.map((m) => m.urgency)).toEqual(["med"]);
  });

  test("with no option stores high", async () => {
    const t = setup();
    const r = await t.run(["em", "plain"]);
    expect(r.code).toBe(0);
    expect(r.rows.map((m) => [m.text, m.urgency])).toEqual([["plain", "high"]]);
  });

  test("an urgency that is not high, med or low is refused and stores nothing", async () => {
    const t = setup();
    const r = await t.run(["em", "bad", "--urgency", "urgent"]);
    expect(r.code).not.toBe(0);
    expect(r.rows).toEqual([]);
  });

  test("a tick tell that sends as devd stores devd as the sender", async () => {
    const t = setup();
    const r = await t.run(["em", "audit line"], { sendAs: "devd" });
    expect(r.rows.map((m) => [m.from_addr, m.urgency])).toEqual([["devd", "high"]]);
  });

  test("a tell with no sender override is from the owner", async () => {
    const t = setup();
    const r = await t.run(["em", "plain"]);
    expect(r.rows.map((m) => m.from_addr)).toEqual(["owner"]);
  });

  test("a tick tell to the owner from devd is stored, as the owner's own line was", async () => {
    const t = setup();
    const r = await t.run(["owner", "BLOCKED: triage"], { sendAs: "devd" });
    expect(r.code).toBe(0);
    expect(r.rows.map((m) => [m.to_addr, m.from_addr])).toEqual([["owner", "devd"]]);
  });
});
