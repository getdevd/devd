import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SID = "55555555-5555-4555-8555-555555555555";
const TEXT = "the build is green";

/** One session row with one pending message from poll; the hook runs with `role` as DEVD_ROLE. */
async function promptWith(
  role: string | undefined,
  from = "poll",
  waitedMs = 0,
  session: string | null = SID,
) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.insertSession({
    session_id: SID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "P",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/w",
    status: "running",
    started_at: 1,
  });
  opened.value.addMessage({ kind: "session-tell", type: "message", from, to: SID, text: TEXT });
  opened.value.close();
  clock.advance(waitedMs);
  let out = "";
  let err = "";
  const deps: CliDeps = {
    clock,
    env: {
      HOME: home,
      ...(session === null ? {} : { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: session }),
      ...(role === undefined ? {} : { DEVD_ROLE: role }),
    },
    cwd: "/nonexistent",
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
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
    readStdin: async () => "{}",
  };
  const code = await main(["hook", "UserPromptSubmit"], deps);
  const reopened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!reopened.ok) throw new Error(reopened.error.kind);
  const pending = reopened.value.pendingMessages([SID]);
  reopened.value.close();
  return { code, out, err, pending };
}

describe("the prompt hook reports state without delivering messages", () => {
  test("a TL and an EM session hold a poll message inside the batch window", async () => {
    for (const role of ["tl", "em"]) {
      const r = await promptWith(role);
      expect(r).toMatchObject({ code: 0, out: "", err: "" });
      expect(r.pending).toHaveLength(1);
    }
  });

  test("a TL and an EM leave poll and owner messages pending", async () => {
    for (const role of ["tl", "em"]) {
      const late = await promptWith(role, "poll", 11 * 60_000);
      expect(late.out).toBe("");
      expect(late.pending[0]?.text).toBe(TEXT);
      const human = await promptWith(role, "owner");
      expect(human.out).toBe("");
      expect(human.pending[0]?.text).toBe(TEXT);
    }
  });

  test("an Engineer session, an unknown role and no role leave the message pending", async () => {
    for (const role of ["engineer", "groomer", "bogus", undefined]) {
      const r = await promptWith(role);
      expect(r.code).toBe(0);
      expect(r.err).toBe("");
      expect(r.out).toBe("");
      expect(r.pending[0]?.text).toBe(TEXT);
    }
  });

  test("the owner and an unknown session id get nothing, inside the window or after it", async () => {
    const GONE = "66666666-6666-4666-8666-666666666666";
    for (const session of [null, GONE]) {
      for (const role of ["tl", "em", "engineer", undefined]) {
        for (const waited of [0, 11 * 60_000]) {
          const r = await promptWith(role, "poll", waited, session);
          expect(r).toMatchObject({ code: 0, out: "", err: "" });
          expect(r.pending[0]?.text).toBe(TEXT);
        }
      }
    }
  });
});
