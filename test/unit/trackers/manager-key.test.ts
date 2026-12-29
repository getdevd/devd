import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { specProject } from "../../../src/cli/review-spec-project.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import * as cards from "../../../src/trackers/cards.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { cardNextRig } from "../../helpers/card-next-rig.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const root = join(import.meta.dir, "..", "..", "..");
const role = (f: string) => readFileSync(join(root, "roles", f), "utf8");
const connection = (api_key_env: string): Connection => ({
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env,
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
});
const single = {
  connections: { one: connection("LINEAR_KEY") },
  projects: { p: { repo: "/r/o/p", connection: "one" } },
} satisfies Config;
const FILE = "LINEAR_KEY=abc\nOTHER_SECRET=zzz\n";

describe("tlConnectionEnv for the EM", () => {
  test("an EM gets the one key variable; an Engineer or no role gets the env back", () => {
    const em = { PATH: "/bin", DEVD_ROLE: "em" };
    const env = cards.tlConnectionEnv(single, undefined, em, "/h", () => FILE);
    expect(env.LINEAR_KEY).toBe("abc");
    expect(Object.keys(env).sort()).toEqual(["DEVD_ROLE", "LINEAR_KEY", "PATH"]);
    for (const input of [{ PATH: "/bin", DEVD_ROLE: "engineer" }, { PATH: "/bin" }]) {
      expect(cards.tlConnectionEnv(single, undefined, input, "/h", () => FILE)).toBe(input);
    }
  });

  test("an EM with a poll.env that lacks the key gets missing-api-key with the file", () => {
    const { factory } = fakeFactory({});
    const open = cards.openTlConnection(single, undefined, { DEVD_ROLE: "em" }, "/h", factory);
    expect(open.ok).toBe(false);
    if (open.ok) return;
    expect(open.error.kind).toBe("missing-api-key");
    expect("file" in open.error ? open.error.file : undefined).toBe(join("/h", "poll.env"));
  });
});

describe("card commands with the key only in poll.env", () => {
  const noKey = { DEVD_TEST_KEY: "" };
  const em = {
    ...noKey,
    DEVD_ROLE: "em",
    DEVD_SESSION_SECRET: "test-secret",
    DEVD_SESSION_ID: "em1",
  };

  test("an EM delivers a comment and runs card next", async () => {
    const t = cardNextRig();
    t.session("em1", "em");
    t.writePollEnv("DEVD_TEST_KEY=fromfile\n");
    const before = t.fake.calls.length;
    const res = await t.cli(["comment", "A-1", "decided: yes", "--project", "p"], em);
    expect(res.err).toBe("");
    expect(res.code).toBe(0);
    expect(JSON.stringify(t.fake.calls.slice(before))).toContain("decided: yes");
    const next = await t.cli(["next", "A-1", "--project", "p"], em);
    expect(next.code).toBe(0);
  });

  test("an Engineer and a no-role caller are refused as before", async () => {
    const t = cardNextRig();
    t.writePollEnv("DEVD_TEST_KEY=fromfile\n");
    const eng = await t.cli(["comment", "A-1", "x", "--project", "p"], {
      ...noKey,
      DEVD_ROLE: "engineer",
    });
    expect(eng.code).not.toBe(0);
    expect(eng.err).not.toContain("poll.env");
    const none = await t.cli(["comment", "A-1", "x", "--project", "p"], noKey);
    expect(none.code).not.toBe(0);
    expect(none.err).not.toContain("poll.env");
    // `card next` refuses these callers at its role check, before any key lookup.
    t.session("eng1", "engineer", "A-1");
    const engineer = {
      ...noKey,
      DEVD_ROLE: "engineer",
      DEVD_SESSION_SECRET: "test-secret",
      DEVD_SESSION_ID: "eng1",
    };
    for (const env of [engineer, noKey]) {
      const next = await t.cli(["next", "A-1", "--project", "p"], env);
      expect(next.code).toBe(1);
      expect(next.err).toMatch(/may not change the pin list|only an EM or TL session/);
      expect(next.err).not.toContain("poll.env");
      expect(t.pins()).toEqual([]);
    }
  });
});

describe("specProject finds the key in poll.env", () => {
  test("two connections, each with its own key, resolve to the card's project", async () => {
    const config = {
      connections: { ca: connection("KEY_A"), cb: connection("KEY_B") },
      projects: {
        A: { repo: "/r/o/a", connection: "ca", spec: { rounds: 3 } },
        B: { repo: "/r/o/b", connection: "cb", spec: { rounds: 3 } },
      },
    } satisfies Config;
    const home = tempDir();
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(join(home, ".devd"));
    writeFileSync(join(home, ".devd", "poll.env"), "KEY_A=a\nKEY_B=b\n");
    const a = new FakeTracker([]);
    const b = new FakeTracker([{ id: "s1", name: "Todo" }]);
    b.put("B-1", "Todo", "t", "", { projectId: "B", projectName: "B" });
    const { factory } = fakeFactory({ ca: a, cb: b });
    const deps: CliDeps = {
      clock: new FakeClock(1),
      env: { HOME: home, DEVD_ROLE: "tl", DEVD_SESSION_ID: "tl1" },
      cwd: "/nonexistent",
      out: () => undefined,
      err: () => undefined,
      which: () => null,
      tracker: factory,
      reviewer: () => {
        throw new Error("never");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("never");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("never");
      },
      readStdin: async () => "",
    };
    const res = await specProject(config, LinearId.parse("B-1"), deps, undefined, false);
    expect(res).toEqual({ project: "B" });
  });
});

describe("the owner-ask role rules", () => {
  const em = role("em.md");
  const tl = role("tl-reference.md");

  test("the em.md command runs and stores a BLOCKED push to the owner", async () => {
    const line = em.split("\n").find((l) => l.includes("--owner-must-clear"));
    expect(line).toBeDefined();
    const span =
      /`(devd tell owner --class BLOCKED --kind owner-finding --owner-must-clear "[^`]*")`/.exec(
        line ?? "",
      );
    expect(span).not.toBeNull();
    const cmd = (span?.[1] ?? "")
      .replace("<what is missing>", "a Linear key")
      .replace("<command>", "devd card comment")
      .replace("<file and variable name, or grant>", "set LINEAR_KEY in poll.env");
    expect(cmd).not.toMatch(/<[^>]*>/);
    const argv = [...cmd.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2] ?? "").slice(1);
    const t = cardNextRig();
    t.session("em1", "em");
    const res = await t.devd(argv, {
      DEVD_ROLE: "em",
      DEVD_SESSION_SECRET: "test-secret",
      DEVD_SESSION_ID: "em1",
    });
    expect(res.out + res.err).not.toMatch(/refused/);
    expect(res.code).toBe(0);
    t.withStore((s) => {
      expect(s.messagesOf(["owner"]).length).toBe(1);
      const ev = s.eventsOfKind("owner.push-class");
      expect(ev).toHaveLength(1);
      expect(ev[0]?.data.class).toBe("BLOCKED");
      expect(ev[0]?.data.owner_must_clear).toBe(true);
    });
  });

  test("the rules exist in both role files", () => {
    expect(tl).toMatch(/`devd ask em "BLOCKED: <what is missing>; needed by <command>; fix:/);
    expect(em).toContain("a TL reports one with `devd tell em`");
    expect(em).toContain("Never put a credential value in a message");
    expect(tl).toContain("Never put a credential value in a message");
    expect(em).toMatch(/`devd messages`[^\n]*skip it if one for the same item exists/);
  });
});
