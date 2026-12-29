/**
 * An open ask to the owner or the EM that names a card (`devd ask --card`) holds that card
 * against an automatic resume. The `stop_actor` hold is unchanged.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ENG = "33333333-3333-4333-8333-333333333333";

/** A store with a gone Engineer session per card that ended with a plain stop. */
function seed(cards: readonly string[], stoppedBy: readonly string[] = []) {
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  for (const card of cards) {
    store.insertSession({
      session_id: `s-${card}`,
      name: `eng:${card}`,
      role: "engineer",
      card_id: card,
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/r",
      status: "running",
      started_at: clock.now(),
    });
    clock.advance(1000);
    store.recordSessionExit(
      `s-${card}`,
      "stop",
      undefined,
      stoppedBy.includes(card) ? { actor: "operator", reason: "hold" } : undefined,
    );
  }
  return store;
}

async function picked(store: Store, ids: readonly string[]): Promise<string[]> {
  const mod = await import("../../../src/tick/tl-wake.ts").catch(() => null);
  expect(mod?.stoppedCards).toBeDefined();
  return mod?.stoppedCards({ store }, ids).map((s) => s.card) ?? [];
}

const ask = (store: Store, card: string | undefined, to = "owner") =>
  store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: `eng:${card ?? "none"}`,
    to,
    text: `question ${card ?? "none"} ${to}`,
    ...(card === undefined ? {} : { card_id: card }),
  });

describe("an open ask holds its card", () => {
  for (const to of ["owner", "em"]) {
    test(`an open ask to ${to} holds the card and an answer frees it`, async () => {
      const store = seed(["A-1", "A-2"]);
      expect(await picked(store, ["A-1", "A-2"])).toEqual(expect.arrayContaining(["A-1", "A-2"]));
      const id = ask(store, "A-1", to);
      const held = await picked(store, ["A-1", "A-2"]);
      expect(held).not.toContain("A-1");
      expect(held).toContain("A-2");
      store.answerMessage(id, `${to}-session-id`, "go on");
      expect(await picked(store, ["A-1", "A-2"])).toContain("A-1");
    });
  }

  test("an ask with no card id holds nothing", async () => {
    const store = seed(["A-1"]);
    ask(store, undefined);
    expect(await picked(store, ["A-1"])).toContain("A-1");
  });

  test("a card with a stop actor stays held in the same setup", async () => {
    const store = seed(["A-1", "A-3"], ["A-3"]);
    ask(store, "A-1");
    const now = await picked(store, ["A-1", "A-3"]);
    expect(now).not.toContain("A-1");
    expect(now).not.toContain("A-3");
  });
});

describe("devd ask --card", () => {
  async function run(extra: string[]) {
    const home = tempDir();
    mkdirSync(join(home, ".devd"));
    writeFileSync(
      join(home, ".devd", "config.json"),
      JSON.stringify({
        claude_model: "claude-opus-5-5",
        machines: { hq: { slots: 4 } },
        projects: { P: { repo: "/p" } },
      }),
    );
    const dbPath = join(home, ".devd", "devd.db");
    const opened = Store.open(dbPath, new FakeClock(1));
    if (!opened.ok) throw new Error(opened.error.kind);
    const base = {
      runtime: "claude",
      handle: "h",
      cwd: "/w",
      machine: "hq",
      status: "running",
      started_at: 1_000,
    } satisfies Partial<NewSession>;
    opened.value.insertSession({
      ...base,
      session_id: "22222222-2222-4222-8222-222222222222",
      name: "tl:P",
      role: "tl",
      card_id: null,
      project: "P",
    });
    opened.value.insertSession({
      ...base,
      session_id: ENG,
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "P",
    });
    opened.value.close();
    const messages = await import("../../../src/cli/messages.ts");
    expect(messages.askCommandWith).toBeDefined();
    const deps: CliDeps = {
      clock: new FakeClock(5_000),
      detachRecovery: () => {},
      env: { HOME: home, DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: ENG },
      cwd: "/nonexistent",
      out: () => {},
      err: () => {},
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
    const code = await messages.askCommandWith(async () => {})(["tl:P", "q", ...extra], deps);
    const s = Store.open(dbPath, new FakeClock(1));
    if (!s.ok) throw new Error(s.error.kind);
    const rows = s.value.messagesOf(["tl:P"]).filter((m) => m.type === "ask");
    s.value.close();
    return { code, cards: rows.map((r) => r.card_id) };
  }

  test("--card stores the card id", async () => {
    expect(await run(["--card", "A-1"])).toEqual({ code: 0, cards: ["A-1"] });
  });

  test("no --card stores the card of the session", async () => {
    expect(await run([])).toEqual({ code: 0, cards: ["A-1"] });
  });
});
