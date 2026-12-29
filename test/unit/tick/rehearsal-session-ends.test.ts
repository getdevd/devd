/** A rehearsal session ends in the next tick pass once the report of its request is stored. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { type SessionRow, Store } from "../../../src/core/store.ts";
import {
  gateRehearsal,
  newestRequest,
  type RehearsalVerdict,
  recordResult,
} from "../../../src/pmv/rehearsal.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { rehearsals } from "../../../src/tick/rehearsal.ts";
import { tempDir } from "../../helpers/tmp.ts";

const VERDICTS: RehearsalVerdict[] = ["CAN_RUN", "SETUP"];
const ENGINEER = "00000000-0000-4000-8000-000000000001";
const REHEARSAL = "00000000-0000-4000-8000-000000000002";
const VERIFIER = "00000000-0000-4000-8000-000000000003";

const config = Config.parse({
  connections: {
    one: {
      kind: "linear",
      workspace: "personal",
      team: "A",
      api_key_env: "K",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
  },
  projects: { p1: { repo: "/repo", connection: "one" } },
});

function world() {
  const dir = tempDir("rehearsal-ends-");
  const opened = Store.open(join(dir, "devd.db"), new FakeClock(1_800_000_000_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const add = (session_id: string, name: string, status: "running" | "gone", verifier?: true) =>
    store.insertSession({
      session_id,
      name,
      role: "engineer",
      card_id: "A-1",
      project: "p1",
      machine: "hq",
      runtime: "fake",
      handle: "h",
      cwd: dir,
      status,
      started_at: 1_000,
      ...(verifier === undefined ? {} : { verifier }),
    });
  add(ENGINEER, "eng:A-1", "gone");
  add(REHEARSAL, "ver:A-1", "running", true);
  gateRehearsal(store, {
    card: "A-1",
    session: ENGINEER,
    checks: [{ n: 2, hash: "h", files: {} }],
    commits: [{ repo: null, commit: "c0ffee" }],
    frame: "f",
  });
  const request = newestRequest(store, "A-1");
  if (request === null) throw new Error("no request");
  store.appendEvent("rehearsal.started", { card: "A-1", request: request.id, session: REHEARSAL });
  return { store, request, add };
}

const ctxOf = (store: Store) => ({ store, config, failed: false, tally: newTally() });
const never = async () => true;

describe("the end of a rehearsal session", () => {
  for (const verdict of VERDICTS) {
    test(`a session with a stored ${verdict} result is stopped, with no message`, async () => {
      const { store, request } = world();
      recordResult(store, request, "report", REHEARSAL, [
        {
          n: 2,
          verdict,
          evidence: "e",
          ...(verdict === "SETUP" ? { cause: "c" } : {}),
          untested: [],
        },
      ]);
      const stopped: string[] = [];
      await rehearsals(ctxOf(store), "p1", never, async (row: SessionRow) => {
        stopped.push(row.session_id);
        return true;
      });
      expect(stopped).toEqual([REHEARSAL]);
      expect(store.eventsOfKind("message.sent")).toEqual([]);
    });
  }

  test("a rehearsal session with no stored result stays", async () => {
    const { store } = world();
    const stopped: string[] = [];
    await rehearsals(ctxOf(store), "p1", never, async (row: SessionRow) => {
      stopped.push(row.session_id);
      return true;
    });
    expect(stopped).toEqual([]);
  });

  test("a verifier of a landed card stays", async () => {
    const { store, request, add } = world();
    recordResult(store, request, "report", REHEARSAL, []);
    add(VERIFIER, "ver:A-1:landed", "running", true);
    const stopped: string[] = [];
    await rehearsals(ctxOf(store), "p1", never, async (row: SessionRow) => {
      stopped.push(row.session_id);
      return true;
    });
    expect(stopped).not.toContain(VERIFIER);
  });

  test("a stop that fails is tried again in the next pass", async () => {
    const { store, request } = world();
    recordResult(store, request, "report", REHEARSAL, []);
    let calls = 0;
    const stop = async () => {
      calls += 1;
      return calls > 1;
    };
    await rehearsals(ctxOf(store), "p1", never, stop);
    await rehearsals(ctxOf(store), "p1", never, stop);
    expect(calls).toBe(2);
  });
});
