/** A prompt that devd types is not an owner prompt; a prompt of a person is marked `source: person`. */

import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { hookCommand } from "../../../src/cli/hook.ts";
import { typeIntoRow } from "../../../src/cli/pane-typing.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { promptSha } from "../../../src/sessions/first-prompt.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { boxOf, EMPTY } from "../../helpers/pane-fixtures.ts";
import { tempDir } from "../../helpers/tmp.ts";

const EM = "77777777-7777-4777-8777-777777777777";
const POINTER = "devd: new message 7 from tl:alpha; run devd inbox";

function world() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const dbPath = join(home, ".devd", "devd.db");
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(dbPath, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession({
    session_id: EM,
    name: "em",
    role: "em",
    card_id: null,
    project: "P",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/w",
    status: "running",
    started_at: 1,
    secret_hash: hashSessionSecret("s"),
  });
  const deps = (stdin: string): CliDeps => ({
    clock,
    env: { HOME: home, DEVD_SESSION_ID: EM, DEVD_SESSION_SECRET: "s", DEVD_ROLE: "em" },
    cwd: "/nonexistent",
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: fakeFactory({}).factory,
    reviewer: () => {
      throw new Error("never");
    },
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("never");
    },
    git: () => async () => ({ ok: true, value: { exitCode: 0, stdout: "", stderr: "" } }),
    codeHost: () => {
      throw new Error("never");
    },
    readStdin: async () => stdin,
  });
  const prompt = async (text: string) => {
    const stdin = JSON.stringify({
      session_id: EM,
      transcript_path: "/t.jsonl",
      cwd: "/w",
      permission_mode: "default",
      hook_event_name: "UserPromptSubmit",
      prompt: text,
    });
    await hookCommand(["UserPromptSubmit"], deps(stdin));
  };
  const prompts = () => store.eventsOfKind("owner_prompt");
  const row = store.getSession(EM);
  if (row === null) throw new Error("row");
  /** devd types `text` into a fake terminal whose Enter empties the box. */
  const type = async (text: string, retry = false) => {
    const keys: unknown[] = [];
    // biome-ignore lint/suspicious/noExplicitAny: only the pane and the keys are read
    const runner: any = {
      pane: async () =>
        ok(keys.includes("Enter") ? EMPTY : retry || keys.length > 0 ? boxOf(text) : EMPTY),
      sendKeys: async (_r: unknown, k: unknown) => {
        keys.push(k);
        return ok(undefined);
      },
    };
    // biome-ignore lint/suspicious/noExplicitAny: no real terminal
    const d: any = { env: { HOME: home }, clock };
    return await typeIntoRow(
      d,
      store,
      runner,
      row,
      [],
      retry ? [] : [7],
      text,
      undefined,
      retry ? { text, onSubmitted: () => {} } : undefined,
    );
  };
  return { store, prompt, prompts, type, home };
}

describe("typed against delivered prompts", () => {
  test("a line devd types is not stored as an owner prompt", async () => {
    const w = world();
    const before = [w.prompts().length, w.store.countOwnerPrompts()];
    expect(await w.type(POINTER)).toBeNull();
    expect(w.store.getFirstPrompt("em")).toBe(promptSha(POINTER));
    await w.prompt(POINTER);
    expect([w.prompts().length, w.store.countOwnerPrompts()]).toEqual(before);
  });

  test("a staged line that is entered later is not stored, and its hash waits", async () => {
    const w = world();
    w.store.setFirstPrompt("em", promptSha(POINTER));
    expect(w.store.getFirstPrompt("em")).toBe(promptSha(POINTER));
    // The retry presses Enter on text typed in an earlier pass, after the row was consumed.
    w.store.setFirstPrompt("em", null);
    expect(await w.type(POINTER, true)).toBeNull();
    expect(w.store.getFirstPrompt("em")).toBe(promptSha(POINTER));
    await w.prompt(POINTER);
    expect(w.prompts()).toHaveLength(0);
  });

  test("a prompt a person types is marked, also when its text equals an earlier devd line", async () => {
    const w = world();
    await w.prompt("stop the deploy");
    expect(w.prompts().map((e) => e.data.source)).toEqual(["person"]);
    await w.type(POINTER);
    await w.prompt(POINTER);
    expect(w.prompts()).toHaveLength(1);
    await w.prompt(POINTER);
    expect(w.prompts().map((e) => e.data.source)).toEqual(["person", "person"]);
  });

  test("a failed typing puts the earlier hash back", async () => {
    const w = world();
    w.store.setFirstPrompt("em", "earlier");
    // biome-ignore lint/suspicious/noExplicitAny: only the pane and the keys are read
    const runner: any = {
      pane: async () => ok(EMPTY),
      sendKeys: async () => ({ ok: false, error: { kind: "keys-failed", detail: "x" } }),
    };
    // biome-ignore lint/suspicious/noExplicitAny: no real terminal
    const d: any = { env: { HOME: w.home }, clock: new FakeClock(5) };
    const row = w.store.getSession(EM);
    if (row === null) throw new Error("row");
    const res = await typeIntoRow(d, w.store, runner, row, [], [7], POINTER);
    expect(res).toMatchObject({ failed: { step: "text" } });
    expect(w.store.getFirstPrompt("em")).toBe("earlier");
  });

  test("a failed typing keeps the new hash while the pane may hold the text", async () => {
    const w = world();
    w.store.setFirstPrompt("em", "earlier");
    let reads = 0;
    // biome-ignore lint/suspicious/noExplicitAny: only the pane and the keys are read
    const runner: any = {
      pane: async () => ok(reads++ === 0 ? EMPTY : boxOf(POINTER)),
      sendKeys: async () => ({ ok: false, error: { kind: "keys-failed", detail: "x" } }),
    };
    // biome-ignore lint/suspicious/noExplicitAny: no real terminal
    const d: any = { env: { HOME: w.home }, clock: new FakeClock(5) };
    const row = w.store.getSession(EM);
    if (row === null) throw new Error("row");
    await typeIntoRow(d, w.store, runner, row, [], [7], POINTER);
    expect(w.store.getFirstPrompt("em")).toBe(promptSha(POINTER));
  });

  test("an Engineer prompt on HQ carries the source only when the worker sends it", () => {
    const w = world();
    const input = {
      uid: "u1",
      session_id: "s",
      project: "P",
      card_id: "A-1",
      text: "go",
    };
    w.store.ingestEngineerPrompt({ ...input, source: "person" }, () => ({
      capture: false,
      retention_days: 0,
    }));
    w.store.ingestEngineerPrompt({ ...input, uid: "u2" }, () => ({
      capture: false,
      retention_days: 0,
    }));
    expect(w.store.eventsOfKind("session.owner-prompt").map((e) => e.data.source)).toEqual([
      "person",
      undefined,
    ]);
  });
});
