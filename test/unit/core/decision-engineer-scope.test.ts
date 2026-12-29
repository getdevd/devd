/** A decision of scope `engineer` reaches every Engineer, running or started later, and no TL or EM. */
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { decisionLine, sendDecisionChanges } from "../../../src/core/decisions.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

test("the change message goes to a running Engineer only; a later Engineer reads the file", async () => {
  const dir = tempDir();
  const opened = Store.open(join(dir, "devd.db"), new FakeClock(1_000_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const session = (name: string, role: "tl" | "engineer", card: string | null) =>
    store.insertSession({
      session_id: `s-${name}`,
      name,
      role,
      card_id: card,
      project: "p1",
      machine: "local",
      runtime: "claude",
      handle: "h",
      cwd: "/x",
      status: "running",
      started_at: 0,
    });
  session("tl:p1", "tl", null);
  session("eng:A-1", "engineer", "A-1");
  const text = "Write an approval file per batch up to 10 USD.";
  const sent = sendDecisionChanges(store, [
    { op: "added", id: "d-00000030", text, scope: "engineer" },
  ]);
  expect(sent).toHaveLength(1);
  const to = (addr: string) =>
    store
      .messagesOf([addr])
      .filter((m) => m.from_addr === "devd")
      .map((m) => m.text);
  expect(to("eng:A-1")).toEqual([`decision added d-00000030 (scope engineer): ${text}`]);
  expect(to("tl:p1")).toEqual([]);
  expect(to("em")).toEqual([]);
  store.close();

  const file = join(dir, "decisions.md");
  writeFileSync(file, `${decisionLine(text, "d-00000030", "2026-11-27", null, "engineer")}\n`);
  // An Engineer started later: the real SessionStart hook prints the decision to it only.
  mkdirSync(join(dir, ".devd"), { recursive: true });
  writeFileSync(join(dir, ".devd", "decisions.md"), readFileSync(file, "utf8"));
  const start = async (role: string) => {
    let out = "";
    const deps: CliDeps = {
      clock: new FakeClock(1_000),
      env: { HOME: dir, DEVD_SESSION_ID: "s9", DEVD_ROLE: role, DEVD_PROJECT: "p1" },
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
        JSON.stringify({ session_id: "x", cwd: "/w", hook_event_name: "SessionStart" }),
    };
    expect(await main(["hook", "SessionStart"], deps)).toBe(0);
    return out;
  };
  expect(await start("engineer")).toContain(text);
  expect(await start("tl")).not.toContain(text);
  expect(await start("em")).not.toContain(text);
});
