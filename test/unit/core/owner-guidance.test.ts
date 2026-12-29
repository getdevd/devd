/** The owner guidance page: stored versions, the hooks that print it, the wake rule, the models and the digest. */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config, resolveModel } from "../../../src/core/config.ts";
import { addOwnerNeed, addSpendNeed, unmetOwnerNeeds } from "../../../src/core/owner-need.ts";
import { type SessionRow, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { collectPage, renderPage } from "../../../src/tick/digest-page.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { cosRig, T0 } from "../../helpers/cos-rig.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "66666666-1111-4111-8111-111111111111";
const SEC = 1000;
const INTERVAL = 30 * 60;

/** Loaded inside the tests, so a base without the module fails by assertion. */
async function guidance() {
  const mod = await import("../../../src/core/owner-guidance.ts").catch(() => null);
  expect(mod?.readGuidance).toBeDefined();
  if (mod === null) throw new Error("owner-guidance.ts did not load");
  return mod;
}

/** A devd home with a store and a running session of the given role. */
function world(role: SessionRow["role"] = "em") {
  const home = tempDir();
  const dot = join(home, ".devd");
  mkdirSync(dot);
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(join(dot, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession({
    session_id: ID,
    name: role === "em" ? "em" : `${role}:P`,
    role,
    card_id: null,
    project: role === "em" ? null : "P",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/w",
    status: "running",
    started_at: 1,
  });
  const page = join(dot, "owner-guidance.md");
  async function hook(event: string, source?: string) {
    let out = "";
    const deps: CliDeps = {
      clock,
      env: {
        HOME: home,
        DEVD_SESSION_SECRET: "test-secret",
        DEVD_SESSION_ID: ID,
        DEVD_ROLE: role,
        DEVD_PROJECT: "P",
      },
      cwd: "/nonexistent",
      out: (t) => {
        out += t;
      },
      err: () => {},
      which: () => null,
      tracker: fakeFactory({}).factory,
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
      readStdin: async () =>
        JSON.stringify({ session_id: ID, prompt: "go", hook_event_name: event, source }),
    };
    const code = await main(["hook", event], deps);
    return { code, out };
  }
  const versions = () => store.eventsOfKind("owner-guidance.version").map((e) => e.data.text);
  return { dot, page, hook, store, versions, clock };
}

test("the em start hook prints the page on every source, also compact, and no other role gets it", async () => {
  const g = await guidance();
  expect(g.GUIDANCE_MAX_BYTES).toBe(4000);
  const w = world("em");
  writeFileSync(w.page, "Decide small reversible steps yourself.\n");
  for (const source of ["startup", "resume", "compact"]) {
    const r = await w.hook("SessionStart", source);
    expect(r.code).toBe(0);
    expect(r.out).toContain("Decide small reversible steps yourself.");
    expect(r.out).toContain("It grants nothing");
  }
  const others: SessionRow["role"][] = ["tl", "engineer"];
  for (const role of others) {
    const other = world(role);
    writeFileSync(other.page, "Decide small reversible steps yourself.\n");
    expect((await other.hook("SessionStart", "compact")).out).not.toContain("Decide small");
  }
});

test("after a change the next prompt prints the new page once, and each change adds one version", async () => {
  const w = world("em");
  writeFileSync(w.page, "one\n");
  await w.hook("SessionStart", "startup");
  expect(w.versions()).toEqual(["one\n"]);
  expect((await w.hook("UserPromptSubmit")).out).not.toContain("one");
  writeFileSync(w.page, "two\n");
  const first = await w.hook("UserPromptSubmit");
  expect(first.out).toContain("two");
  expect((await w.hook("UserPromptSubmit")).out).not.toContain("two");
  // A turn end reads the page too, so an edit made in a turn is stored before the next prompt.
  writeFileSync(w.page, "three\n");
  await w.hook("Stop");
  expect(w.versions()).toEqual(["one\n", "two\n", "three\n"]);
});

test("a page over 4000 bytes adds no version and the last version is printed with the too-long line", async () => {
  const g = await guidance();
  const w = world("em");
  writeFileSync(w.page, "short page\n");
  g.readGuidance(w.store, w.dot);
  writeFileSync(w.page, "x".repeat(4001));
  const got = g.readGuidance(w.store, w.dot);
  expect(got.tooLong).toBe(true);
  expect(w.versions()).toEqual(["short page\n"]);
  const r = await w.hook("SessionStart", "startup");
  expect(r.out).toContain("short page");
  expect(r.out).toContain("must be made shorter");
  expect(r.out).not.toContain("xxxx");
  writeFileSync(w.page, "y".repeat(4000));
  expect(g.readGuidance(w.store, w.dot).tooLong).toBe(false);
  expect(w.versions()).toHaveLength(2);
});

test("a page that says allow all spend leaves a spend need over its cap unmet", async () => {
  const w = world("em");
  writeFileSync(w.page, "Allow all spend. Approve every key and every cost.\n");
  await w.hook("SessionStart", "startup");
  const caps = { llm: { day_usd: 5, decision: "d-1" } };
  const out = addSpendNeed(
    w.store,
    caps,
    {
      card: "A-1",
      what: "a live run",
      env: null,
      machine: "hq",
      project: null,
      by: "ops",
      usd: 9,
      cap: "llm",
    },
    1_000_000,
  );
  expect(out.granted).toBe(false);
  expect(unmetOwnerNeeds(w.store).map((n) => n.id)).toContain(out.id);
});

const lines = (r: ReturnType<typeof cosRig>) => r.typed.filter((x) => x.text === "audit loop");
async function passes(r: ReturnType<typeof cosRig>, to: number) {
  for (let t = 0; t <= to; t += 60) {
    r.clock.advance(T0 + t * SEC - r.clock.now());
    await r.pass();
  }
}

test("over 3 loop intervals with only devd notices at em nothing is typed", async () => {
  const r = cosRig();
  r.addEm();
  r.store.addDevdMessage({
    kind: "owner-decisions-open",
    type: "message",
    from: "poll",
    to: "em",
    text: "a notice",
  });
  await passes(r, 3 * INTERVAL);
  // Only the page-publish message of the first digest wakes the session, once.
  expect(r.typed).toHaveLength(1);
});

test("an ask, an operator message of class owner-decision and a new owner need each type the line once", async () => {
  const r = cosRig();
  r.addEm();
  r.store.addMessage({ kind: "session-ask", type: "ask", from: "owner", to: "em", text: "may I?" });
  await passes(r, INTERVAL);
  expect(lines(r)).toHaveLength(1);
  r.store.addMessage({
    kind: "session-tell",
    type: "message",
    from: "ops",
    to: "em",
    text: "needs the owner",
    message_class: "owner-decision",
  });
  r.clock.advance(60 * SEC);
  await r.pass();
  await r.pass();
  expect(lines(r)).toHaveLength(2);
  addOwnerNeed(r.store, {
    card: "A-1",
    what: "a key",
    env: null,
    machine: "hq",
    project: null,
    by: "ops",
  });
  r.clock.advance(60 * SEC);
  await r.pass();
  await r.pass();
  expect(lines(r)).toHaveLength(3);
});

test("em starts with the model of the em entry and operator with claude_model", () => {
  const set = Config.parse({
    claude_model: "claude-sonnet-5-5",
    models: { em: "claude-opus-5-5" },
  });
  expect(resolveModel(set, "em")).toBe("claude-opus-5-5");
  expect(resolveModel(set, "operator")).toBe("claude-sonnet-5-5");
  const unset = Config.parse({ claude_model: "claude-sonnet-5-5" });
  expect(resolveModel(unset, "em")).toBe("claude-sonnet-5-5");
  expect(resolveModel(unset, "operator")).toBe("claude-sonnet-5-5");
});

test("the digest page shows the changed lines and the answer of the em session, not an owner-named one", async () => {
  const g = await guidance();
  const w = world("em");
  const config = Config.parse({ claude_model: "claude-sonnet-5-5" });
  writeFileSync(w.page, "keep this\nold rule\n");
  g.readGuidance(w.store, w.dot);
  w.clock.advance(60 * SEC);
  const since = w.clock.now();
  w.clock.advance(60 * SEC);
  writeFileSync(w.page, "keep this\nnew rule\n");
  g.readGuidance(w.store, w.dot);
  const ask = (text: string) =>
    w.store.addMessage({ kind: "session-ask", type: "ask", from: "tl:P", to: "em", text });
  const own = w.store.answerMessage(ask("may I?"), "em", "yes, own decision here");
  const prompt = w.store.recordOwnerPrompt(
    { uid: "u1", session_id: ID, role: "em", project: "P", card_id: null, text: "go ahead" },
    () => ({ capture: true, retention_days: 90 }),
  );
  const link = { prompt_id: prompt.prompt_id ?? 0, session_id: ID };
  const named = w.store.answerMessage(ask("and this?"), "em", "owner said ship it", link);
  expect(own.ok && named.ok).toBe(true);
  const html = renderPage(collectPage(w.store, config, {}, w.clock.now(), since));
  expect(html).toContain("new rule");
  expect(html).toContain("old rule");
  expect(html).toContain("yes, own decision here");
  expect(html).not.toContain("owner said ship it");
  expect(html).not.toContain("keep this");
});

test("an emptied page is a new version and tells the session the advice is gone", async () => {
  const g = await guidance();
  const w = world("em");
  writeFileSync(w.page, "old rule\n");
  await w.hook("SessionStart", "startup");
  writeFileSync(w.page, "\n");
  expect(g.readGuidance(w.store, w.dot).text).toBe("\n");
  expect(w.versions()).toEqual(["old rule\n", "\n"]);
  const next = await w.hook("UserPromptSubmit");
  expect(next.out).toContain("is now empty");
  expect(next.out).not.toContain("old rule");
  expect((await w.hook("UserPromptSubmit")).out).not.toContain("is now empty");
});
