import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { hookCommand } from "../../../src/cli/hook.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { addOwnerNeed, meetOwnerNeed, unmetOwnerNeeds } from "../../../src/core/owner-need.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const EM = "77777777-7777-4777-8777-777777777777";
const TL = "66666666-6666-4666-8666-666666666666";
const QUESTION = "Is the sandbox step done?";

type Role = "em" | "tl";

function world() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const dbPath = join(home, ".devd", "devd.db");
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(dbPath, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const add = (id: string, name: string, role: Role) =>
    store.insertSession({
      session_id: id,
      name,
      role,
      card_id: null,
      project: "P",
      machine: "hq",
      runtime: "claude",
      handle: `h-${id}`,
      cwd: "/w",
      status: "running",
      started_at: 1,
      secret_hash: hashSessionSecret("s"),
    });
  add(EM, "em", "em");
  add(TL, "tl:P", "tl");
  store.close();
  const open = () => {
    const again = Store.open(dbPath, clock);
    if (!again.ok) throw new Error("reopen");
    return again.value;
  };
  /** Adds a need of card A-1. */
  const need = (reply?: string[]) => {
    const store = open();
    const id = addOwnerNeed(store, {
      card: "A-1",
      what: "confirm the sandbox step",
      env: null,
      machine: "hq",
      project: "P",
      by: "owner",
      ...(reply === undefined ? {} : { reply }),
    });
    store.close();
    return id;
  };
  /** Runs one hook as session `id` of `role` with `stdin`; returns the exit code and a fresh store. */
  const run = async (hook: string, id: string, role: Role, stdin: string) => {
    const deps: CliDeps = {
      clock,
      env: {
        HOME: home,
        DEVD_SESSION_ID: id,
        DEVD_SESSION_SECRET: "s",
        DEVD_ROLE: role,
        DEVD_PROJECT: "P",
      },
      cwd: "/nonexistent",
      out: () => {},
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
      readStdin: async () => stdin,
    };
    const code = await hookCommand([hook], deps);
    const again = Store.open(dbPath, clock);
    if (!again.ok) throw new Error("reopen");
    return { code, store: again.value };
  };
  return { need, run, open };
}

const options = (...labels: string[]) =>
  labels.map((label) => ({ label, description: `means ${label}` }));

/** The PostToolUse input of Claude Code for one answered pop-up, in the shape of a real capture. */
function answered(source: string | undefined, answer: string, tool = "AskUserQuestion") {
  const questions = [
    { question: QUESTION, header: "Sandbox", multiSelect: false, options: options("done", "skip") },
  ];
  return JSON.stringify({
    session_id: "34500f9a-e22a-4d62-917d-b85b7629c014",
    cwd: "/w",
    permission_mode: "bypassPermissions",
    hook_event_name: "PostToolUse",
    tool_name: tool,
    tool_input: {
      questions,
      ...(source === undefined ? {} : { metadata: { source } }),
      answers: { [QUESTION]: answer },
      annotations: {},
    },
    tool_response: { questions, answers: { [QUESTION]: answer }, annotations: {} },
    tool_use_id: "toolu_01RjqMGgi6S1XZf6yecXVfb9",
    duration_ms: 1,
  });
}

const eventsOf = (store: Store, kind: string) => store.eventsOfKind(kind);

describe("PostToolUse from the EM's choice pop-up", () => {
  test("a reply word meets the need, by the owner", async () => {
    const w = world();
    const id = w.need();
    const { store: after } = await w.run("PostToolUse", EM, "em", answered(`need:${id}`, "Done"));
    expect(unmetOwnerNeeds(after).map((n) => n.id)).not.toContain(id);
    const [met] = eventsOf(after, "owner_need.met");
    expect(met?.data).toMatchObject({ need: id, by: "owner" });
    expect(eventsOf(after, "owner_need.answered")).toEqual([]);
    after.close();
  });

  test("a need's own reply words replace the default ones", async () => {
    const w = world();
    const id = w.need(["reconnected"]);
    const no = await w.run("PostToolUse", EM, "em", answered(`need:${id}`, "done"));
    expect(unmetOwnerNeeds(no.store).map((n) => n.id)).toContain(id);
    no.store.close();
    const yes = await w.run("PostToolUse", EM, "em", answered(`need:${id}`, " Reconnected "));
    expect(unmetOwnerNeeds(yes.store).map((n) => n.id)).not.toContain(id);
    yes.store.close();
  });

  test("another answer leaves the need unmet and is recorded", async () => {
    const w = world();
    const id = w.need();
    const { store } = await w.run("PostToolUse", EM, "em", answered(`need:${id}`, "Not yet"));
    expect(unmetOwnerNeeds(store).map((n) => n.id)).toContain(id);
    const [recorded] = eventsOf(store, "owner_need.answered");
    expect(recorded?.data).toEqual({ need: id, card: "A-1", answer: "Not yet" });
    expect(eventsOf(store, "owner_need.met")).toEqual([]);
    store.close();
  });

  test("meets nothing and records nothing for a TL, no source, a met need or no need", async () => {
    const w = world();
    const id = w.need();
    const gone = w.need();
    const done = w.open();
    meetOwnerNeed(done, gone, "owner");
    done.close();
    const cases: [string, Role, string][] = [
      ["a TL session", "tl", answered(`need:${id}`, "Done")],
      ["no source", "em", answered(undefined, "Done")],
      ["a met need", "em", answered(`need:${gone}`, "Done")],
      ["no such need", "em", answered("need:9999", "Done")],
      ["another source", "em", answered("something", "Done")],
      ["another tool", "em", answered(`need:${id}`, "Done", "Bash")],
    ];
    for (const [label, role, input] of cases) {
      const { code, store } = await w.run("PostToolUse", role === "em" ? EM : TL, role, input);
      expect(code, label).toBe(0);
      expect(
        unmetOwnerNeeds(store).map((n) => n.id),
        label,
      ).toEqual([id]);
      expect(eventsOf(store, "owner_need.answered"), label).toEqual([]);
      expect(
        eventsOf(store, "owner_need.met").map((e) => e.data.need),
        label,
      ).toEqual([gone]);
      store.close();
    }
  });
});

/** The PreToolUse input for one pop-up with these option labels. */
const asking = (...labels: string[]) =>
  JSON.stringify({
    session_id: "34500f9a-e22a-4d62-917d-b85b7629c014",
    cwd: "/w",
    hook_event_name: "PreToolUse",
    tool_name: "AskUserQuestion",
    tool_input: {
      questions: [
        { question: QUESTION, header: "Sandbox", multiSelect: false, options: options(...labels) },
      ],
      metadata: { source: "need:1" },
    },
  });

describe("PreToolUse for the EM's choice pop-up", () => {
  test("an option that holds a devd command is blocked", async () => {
    const w = world();
    const { code, store } = await w.run(
      "PreToolUse",
      EM,
      "em",
      asking("Run devd owner-need met 12", "skip"),
    );
    expect(code).toBe(2);
    store.close();
  });

  test("a plain option is allowed", async () => {
    const w = world();
    const { code, store } = await w.run("PreToolUse", EM, "em", asking("Done", "skip"));
    expect(code).toBe(0);
    store.close();
  });

  test("a word that only contains devd is allowed", async () => {
    const w = world();
    const { code, store } = await w.run("PreToolUse", EM, "em", asking("Done", "Ask devdata"));
    expect(code).toBe(0);
    store.close();
  });
});
