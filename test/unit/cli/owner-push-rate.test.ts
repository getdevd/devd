import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import * as messages from "../../../src/cli/messages.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HOUR = 3_600_000;
const EMP = "55555555-5555-4555-8555-555555555555";
const TLP = "22222222-2222-4222-8222-222222222222";

const row = (over: Partial<NewSession>): NewSession => ({
  session_id: EMP,
  name: "em",
  role: "em",
  card_id: null,
  project: null,
  machine: "hq",
  runtime: "claude",
  handle: "h",
  cwd: "/w",
  status: "running",
  started_at: 1_000,
  ...over,
});

function setup(push?: unknown) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      machines: { hq: { slots: 4 } },
      projects: { P: { repo: "/p" } },
      ...(push === undefined ? {} : { push }),
    }),
  );
  const dbPath = join(home, ".devd", "devd.db");
  const opened = Store.open(dbPath, new FakeClock(1));
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.insertSession(row({}));
  opened.value.insertSession(
    row({ session_id: TLP, name: "tl:P", role: "tl", project: "P", card_id: null }),
  );
  opened.value.close();

  async function tell(at: number, to: string, text: string, session: string | null = EMP) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock: new FakeClock(at),
      env: {
        HOME: home,
        ...(session === null
          ? {}
          : { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: session }),
      },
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
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("no runner");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("no code host");
      },
      readStdin: async () => "",
    };
    expect(messages.tellCommandWith).toBeDefined();
    const code = await messages.tellCommandWith(async () => {})(
      [
        to,
        text,
        ...((to === "owner" || to === "lead") && session === EMP
          ? ["--kind", "owner-finding"]
          : []),
      ],
      deps,
    );
    return { code, out, err };
  }
  function stored() {
    const s = Store.open(dbPath, new FakeClock(1));
    if (!s.ok) throw new Error(s.error.kind);
    const rows = s.value.messagesOf(["owner"]).filter((m) => m.from_addr !== "owner");
    s.value.close();
    return rows;
  }
  return { tell, stored };
}

const T0 = 10_000_000;

describe("EM push rate to the owner", () => {
  test("the fifth tell in an hour is refused with the next time", async () => {
    const t = setup();
    for (let i = 0; i < 4; i++)
      expect((await t.tell(T0 + i * 1000, "owner", `SUMMARY n${i}`)).code).toBe(0);
    const r = await t.tell(T0 + 5000, "owner", "SUMMARY n5");
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("owner push rate reached");
    expect(r.err).toContain(new Date(T0 + HOUR).toISOString());
    expect(r.out).toContain(new Date(T0 + HOUR).toISOString());
    // A refused tell is not stored.
    expect(t.stored().map((m) => m.text)).not.toContain("SUMMARY n5");
    expect(t.stored()).toHaveLength(4);
  });

  test("push.max_per_hour 2 refuses the third and names oldest plus one hour", async () => {
    const t = setup({ max_per_hour: 2 });
    await t.tell(T0, "owner", "SUMMARY a");
    await t.tell(T0 + 60_000, "owner", "SUMMARY b");
    const r = await t.tell(T0 + 120_000, "owner", "SUMMARY c");
    expect(r.code).not.toBe(0);
    expect(r.err).toContain(new Date(T0 + HOUR).toISOString());
  });

  test("exactly one hour after the oldest is delivered; one second earlier is refused", async () => {
    const t = setup({ max_per_hour: 1 });
    expect((await t.tell(T0, "owner", "SUMMARY a")).code).toBe(0);
    expect((await t.tell(T0 + HOUR - 1000, "owner", "SUMMARY b")).code).not.toBe(0);
    expect((await t.tell(T0 + HOUR, "owner", "SUMMARY c")).code).toBe(0);
  });

  test("a BLOCKED tell is never refused and is not counted", async () => {
    const t = setup({ max_per_hour: 1 });
    expect((await t.tell(T0, "owner", "BLOCKED: need a key")).code).toBe(0);
    expect((await t.tell(T0 + 1, "owner", "BLOCKED: again")).code).toBe(0);
    expect((await t.tell(T0 + 2, "owner", "SUMMARY a")).code).toBe(0);
    expect((await t.tell(T0 + 3, "owner", "BLOCKED: third")).code).toBe(0);
    expect((await t.tell(T0 + 4, "owner", "SUMMARY b")).code).not.toBe(0);
  });

  test("lead-to-EM and TL tells are stored and not counted", async () => {
    const t = setup({ max_per_hour: 1 });
    for (let i = 0; i < 3; i++) {
      expect((await t.tell(T0 + i, "em", `from the lead ${i}`, null)).code).toBe(0);
      expect((await t.tell(T0 + i, "eng:A-1", `from the tl ${i}`, TLP)).code).toBe(0);
      expect((await t.tell(T0 + i, "tl:P", `from the em ${i}`)).code).toBe(0);
    }
    expect((await t.tell(T0 + 10, "owner", "SUMMARY a")).code).toBe(0);
    expect((await t.tell(T0 + 11, "owner", "SUMMARY b")).code).not.toBe(0);
  });

  test("a direct tell that only contains BLOCKED after a SUMMARY line is counted", async () => {
    const t = setup({ max_per_hour: 1 });
    expect((await t.tell(T0, "owner", "SUMMARY\nBLOCKED: not a blocked tell")).code).toBe(0);
    expect((await t.tell(T0 + 1, "owner", "SUMMARY b")).code).not.toBe(0);
  });

  test("a lead route tell counts, and a BLOCKED one through it does not", async () => {
    const t = setup({ max_per_hour: 1 });
    expect((await t.tell(T0, "lead", "BLOCKED: need a key")).code).toBe(0);
    expect((await t.tell(T0 + 1, "lead", "status a")).code).toBe(0);
    expect((await t.tell(T0 + 2, "lead", "BLOCKED: again")).code).toBe(0);
    expect((await t.tell(T0 + 3, "lead", "status b")).code).not.toBe(0);
  });
});

describe("push.max_per_hour config", () => {
  const parse = (v: unknown) => Config.safeParse({ push: { max_per_hour: v } });
  for (const bad of [0, -1, 1.5, "4", null])
    test(`${JSON.stringify(bad)} fails with the key name`, () => {
      const r = parse(bad);
      expect(r.success).toBe(false);
      expect(JSON.stringify(r.error?.issues.map((i) => i.path))).toContain("max_per_hour");
    });
  test("1 and 4 pass", () => {
    expect(parse(1).success).toBe(true);
    expect(parse(4).success).toBe(true);
  });
});
