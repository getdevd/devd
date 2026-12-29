/**
 * `devd tell --wait-for` records one wait per target and prerequisite and sends no message; the tick
 * wakes the owner once when the clearing card is Done, and not again after a restart.
 */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { SlotCtx } from "../../../src/tick/finish.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { world } from "../../helpers/tl-wake-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

async function tell(home: string, args: string[]) {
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
  };
  return { code: await main(["tell", ...args], deps), out, err };
}

async function wakeFn(): Promise<(ctx: SlotCtx, project: string) => Promise<void>> {
  const mod = await import("../../../src/tick/wait-record.ts").catch(() => null);
  expect(mod?.wakeClearedWaits).toBeDefined();
  return (ctx, project) => mod?.wakeClearedWaits(ctx, project) ?? Promise.resolve();
}

const FLAGS = [
  "--wait-for",
  "dep-x",
  "--owner",
  "em",
  "--clears-on",
  "A-1",
  "--next",
  "resume A-2",
];

test("ten notices for one dependency store one wait and no message", async () => {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ claude_model: "claude-opus-5-5", projects: { p: { repo: "/p" } } }),
  );
  const outs: string[] = [];
  for (let i = 0; i < 10; i++) {
    const r = await tell(home, ["tl:p", "installer notice", ...FLAGS]);
    expect(r.code).toBe(0);
    outs.push(r.out);
  }
  expect(outs.filter((o) => o === "waiting dep-x\n")).toHaveLength(1);
  expect(outs.filter((o) => o === "waiting dep-x (unchanged)\n")).toHaveLength(9);
  const opened = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1));
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const waits = store.eventsOfKind("wait.recorded");
  expect(waits).toHaveLength(1);
  expect(waits[0]?.data).toMatchObject({
    to: "tl:p",
    project: "p",
    prerequisite: "dep-x",
    owner: "em",
    clears_on: "A-1",
    next: "resume A-2",
  });
  expect(store.messagesOf(["tl:p"])).toHaveLength(0);
  store.close();
});

test("a partial set of wait flags is refused", async () => {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ projects: {} }));
  const r = await tell(home, ["tl:p", "x", "--wait-for", "dep-x"]);
  expect(r.code).toBe(2);
});

function waitEvent(w: ReturnType<typeof world>, next: string) {
  w.store.appendEvent("wait.recorded", {
    to: "tl:p",
    project: "p",
    prerequisite: "dep-x",
    owner: "em",
    clears_on: "A-1",
    next,
  });
}

test("the owner is woken once when the clearing card is Done, also across a restart", async () => {
  const w = world();
  const wake = await wakeFn();
  waitEvent(w, "resume A-2");
  await wake(w.ctx, "p");
  expect(w.store.messagesOf(["em"])).toHaveLength(0);
  w.store.appendEvent("card.moved", { card: "A-1", state: "done" });
  await wake(w.ctx, "p");
  await wake(w.ctx, "p");
  w.store.close();
  // A restart: the same file, a new store and a new context.
  const reopened = Store.open(join(w.dir, "devd.db"), new FakeClock(1));
  if (!reopened.ok) throw new Error(reopened.error.kind);
  await wake({ ...w.ctx, store: reopened.value }, "p");
  const sent = reopened.value.messagesOf(["em"]);
  expect(sent).toHaveLength(1);
  expect(sent[0]?.text).toContain("resume A-2");
  reopened.value.close();
});

test("an unchanged wait survives a restart with no wake", async () => {
  const w = world();
  const wake = await wakeFn();
  waitEvent(w, "go");
  w.store.close();
  const reopened = Store.open(join(w.dir, "devd.db"), new FakeClock(1));
  if (!reopened.ok) throw new Error(reopened.error.kind);
  await wake({ ...w.ctx, store: reopened.value }, "p");
  expect(reopened.value.messagesOf(["em"])).toHaveLength(0);
  expect(reopened.value.eventsOfKind("wait.recorded")).toHaveLength(1);
  reopened.value.close();
});

test("a card reopened after Done does not clear the wait", async () => {
  const w = world();
  const wake = await wakeFn();
  w.store.appendEvent("card.moved", { card: "A-1", state: "done" });
  w.store.appendEvent("card.moved", { card: "A-1", state: "in_progress" });
  waitEvent(w, "go");
  await wake(w.ctx, "p");
  expect(w.store.messagesOf(["em"])).toHaveLength(0);
});
