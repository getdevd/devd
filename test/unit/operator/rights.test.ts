import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

function build(enabled: boolean) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const configPath = join(home, ".devd", "config.json");
  writeFileSync(
    configPath,
    JSON.stringify({ connections: {}, projects: {}, machines: {}, operator: { enabled } }),
  );
  writeFileSync(
    join(home, ".devd", "decisions.md"),
    "- Keep. (decision d-aaaaaaaa, added 2026-10-01)\n",
  );
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock, { operatorOn: enabled });
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  store.addGapResource("", "decision", "r");
  const rows: [string, string, "em" | "operator" | "tl"][] = [
    ["em1", "em", "em"],
    ["ops1", "ops", "operator"],
    ["tl1", "tl:p", "tl"],
  ];
  for (const [id, name, role] of rows)
    store.insertSession({
      session_id: id,
      name,
      role,
      card_id: null,
      project: role === "tl" ? "p" : null,
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: "/w",
      status: "running",
      started_at: 1,
      secret_hash: hashSessionSecret("s"),
    });
  const { factory } = fakeFactory({ one: new FakeTracker([]) });
  const run = async (argv: string[], env: Record<string, string> = {}) => {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home, ...env },
      cwd: "/nonexistent",
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: factory,
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("no session");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("no ship");
      },
      readStdin: async () => "",
    };
    return { code: await main(argv, deps), out, err };
  };
  const as = (id: string, role: string) => ({
    DEVD_SESSION_ID: id,
    DEVD_SESSION_SECRET: "s",
    DEVD_ROLE: role,
  });
  return { store, clock, run, as, configPath, home };
}

/** The setup must succeed; a failure is reported as a failed assertion, not as a thrown error. */
function world(enabled = true) {
  try {
    return build(enabled);
  } catch (e) {
    expect(String(e)).toBe("the operator world builds");
    throw e;
  }
}

const count = (s: Store) => s.messagesOf(["owner"]).length;

describe("the operator and the owner address", () => {
  test("every send to the owner is refused with no row, and names the session at em", async () => {
    const w = world();
    const ops = w.as("ops1", "operator");
    const first = w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:p",
      to: "owner",
      text: "x",
      class: "goal",
    });
    const before = count(w.store);
    const calls = [
      ["tell", "owner", "BLOCKED: need a key"],
      [
        "ask",
        "owner",
        "BLOCKED: need a key",
        "--class",
        "goal",
        "--default",
        "no",
        "--timeout",
        "1",
      ],
      ["tell", "lead", "SUMMARY: all well"],
      ["answer", String(first), "yes", "--as-owner"],
    ];
    for (const argv of calls) {
      const r = await w.run(argv, ops);
      expect(r.code).not.toBe(0);
      expect(r.err).toMatch(/session at em|em session|em\b/);
    }
    expect((await w.run(["owner", "close", String(first)], ops)).err).toContain("session at em");
    expect(count(w.store)).toBe(before);
    expect(w.store.refusedPushes()).toEqual([]);
    // The owner's close and a tick notice work as before.
    expect((await w.run(["owner", "close", String(first)])).code).toBe(0);
    const notice = w.store.addDevdMessage({
      kind: "tick-flag",
      type: "message",
      from: "tick",
      to: "owner",
      text: "BLOCKED: x",
    });
    // A notice of devd's own code is not stored in the owner's window; the operator rule moves it on.
    expect(w.store.getMessage(notice)?.to_addr).toBe("ops");
    expect(count(w.store)).toBe(before);
  });

  test("the commands limited to the EM work for the operator as they do for the EM", async () => {
    const w = world();
    const ops = w.as("ops1", "operator");
    for (const c of ["A-1", "A-2"])
      await w.run(["owner-need", "add", c, `need ${c}`, "--kind", "decision", "--resource", "r"]);
    expect((await w.run(["owner-need", "close", "1", "--reason", "moot"], ops)).code).toBe(0);
    const added = await w.run(["decision", "add", "New rule."], ops);
    expect(added.code).toBe(0);
    expect(readFileSync(join(w.home, ".devd", "decisions.md"), "utf8")).toContain("New rule.");
    const milestone = await w.run(["milestone", "add", "M9"], ops);
    expect(milestone.err).not.toContain("only the owner or an EM session");
  });
});

describe("devd operator on and off", () => {
  test("on moves 2 notices and 1 ask, off moves all 5 back, and the owner's line stays", async () => {
    const w = world(false);
    const s = w.store;
    const notice = () =>
      s.addDevdMessage({
        kind: "bun-pin-drift",
        type: "message",
        from: "tick",
        to: "em",
        text: "landed",
      });
    const n1 = notice();
    const n2 = notice();
    const ask = s.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:p",
      to: "em",
      text: "q",
    });
    const line = s.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to: "em",
      text: "hello",
    });
    const where = (id: number) => s.getMessage(id)?.to_addr;
    const refused = await w.run(["operator", "on"], w.as("em1", "em"));
    expect(refused.code).not.toBe(0);
    expect(where(n1)).toBe("em");
    const on = await w.run(["operator", "on"]);
    expect(on.err).toBe("");
    expect(on.code).toBe(0);
    // The notice of the config change that `operator on` itself tells is moved too.
    expect(on.out).toContain("moved 4 ");
    expect([n1, n2, ask].map(where)).toEqual(["ops", "ops", "ops"]);
    expect(where(line)).toBe("em");
    expect(JSON.parse(readFileSync(w.configPath, "utf8")).operator.enabled).toBe(true);
    // The test's own store learns the setting, as a store opened after the config edit would.
    s.setOperatorOn(true);
    const more = [notice(), notice()];
    expect(more.map(where)).toEqual(["ops", "ops"]);
    const off = await w.run(["operator", "off"]);
    expect(off.code).toBe(0);
    expect(off.out).toContain("moved 7 ");
    expect([n1, n2, ask, ...more].map(where)).toEqual(["em", "em", "em", "em", "em"]);
    expect(where(line)).toBe("em");
    expect(JSON.parse(readFileSync(w.configPath, "utf8")).operator.enabled).toBe(false);
  });

  test("the operator's ask for the owner is answered by the session at em with the owner's prompt", async () => {
    const w = world();
    const ask = w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "ops",
      to: "em",
      message_class: "owner-decision",
      text: "use the shared key?",
    });
    expect(w.store.getMessage(ask)?.to_addr).toBe("em");
    w.clock.advance(1000);
    const prompt = w.store.recordOwnerPrompt(
      {
        uid: "u1",
        session_id: "em1",
        role: "em",
        project: "p",
        card_id: null,
        text: "yes, use it",
      },
      () => ({ capture: true, retention_days: 30 }),
    );
    const answered = await w.run(
      ["answer", String(ask), "yes", "--owner-prompt", String(prompt.prompt_id)],
      w.as("em1", "em"),
    );
    expect(answered.code).toBe(0);
    const inbox = await w.run(["inbox"], w.as("ops1", "operator"));
    expect(inbox.out).toContain("yes");
    const replies = w.store.messagesOf(["ops"]).filter((m) => m.reply_to === ask);
    expect(replies).toHaveLength(1);
  });
});

describe("the operator's config change notice", () => {
  test("is a record that wakes ops, and never reaches the owner or the owner window", async () => {
    const w = world();
    const before = count(w.store);
    const set = await w.run(
      ["config", "set", "tick.step_error_limit", "7"],
      w.as("ops1", "operator"),
    );
    expect(set.err).toBe("");
    expect(set.code).toBe(0);
    expect(count(w.store)).toBe(before);
    expect(w.store.messagesOf(["ops"]).map((m) => m.text)).toEqual([]);
    const note = w.store
      .messagesOf(["ops1"])
      .find((m) => m.text === "devd config: tick.step_error_limit changed from unset to 7");
    expect(note?.message_kind).toBe("config-recorded");
    expect(note?.acked_at).not.toBeNull();
  });
});
