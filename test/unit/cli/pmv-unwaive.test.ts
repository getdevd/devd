import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { checkHolds } from "../../../src/tick/done.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CARD = CardId.parse("A-1");
const COMMIT = "a".repeat(40);
const USAGE = { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 };

function setup() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ claude_model: "m" }));
  const clock = new FakeClock(5_000);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.upsertCard({
    card_id: CARD,
    repo: "r",
    card_class: null,
    spawn_time: 1,
    merge_time: 1_000,
    wall_time_ms: null,
    input_tokens: null,
    cache_read_tokens: null,
    cache_creation_tokens: null,
    output_tokens: null,
  });
  store.appendEvent("card.landed", {
    card: "A-1",
    connection: "c",
    seq: 1,
    commit: COMMIT,
    repos: [],
  });
  store.recordLanding(CARD, COMMIT);
  store.recordPmvVerdict(
    {
      card_id: CARD,
      commit_sha: COMMIT,
      verdict: "FAIL",
      criteria: JSON.stringify([{ n: 2, verdict: "FAIL", evidence: "bad" }]),
    },
    USAGE,
  );
  const session = (role: "engineer" | "tl", id: string) =>
    store.insertSession({
      session_id: id,
      name: role === "tl" ? "tl:p" : "eng:A-1",
      role,
      card_id: role === "tl" ? null : "A-1",
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: home,
      status: "running",
      started_at: 1,
      secret_hash: null,
    });
  const run = async (argv: readonly string[], env: Record<string, string> = {}) => {
    let out = "";
    let err = "";
    const { factory } = fakeFactory({});
    const deps: CliDeps = {
      clock,
      env: { HOME: home, ...env },
      cwd: home,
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
        throw new Error("no runner");
      },
      codeHost: () => {
        throw new Error("no code host");
      },
      git: () => async () => ok({ exitCode: 0, stdout: "", stderr: "" }),
      readStdin: async () => "",
    };
    return { code: await main(argv, deps), out, err };
  };
  return { store, session, run };
}

const waive = ["pmv", "waive", "--card", "A-1", "--criterion", "2", "--reason", "no staging"];
const unwaive = ["pmv", "unwaive", "--card", "A-1", "--criterion", "2", "--reason", "take back"];

describe("devd pmv unwaive", () => {
  test("ends the waiver, so the check no longer holds; a later waiver holds again", async () => {
    const t = setup();
    expect((await t.run(waive)).code).toBe(0);
    expect(checkHolds(t.store, "A-1", COMMIT)).toBe(true);
    const res = await t.run(unwaive);
    expect(res.code).toBe(0);
    expect(t.store.landedEventsOfKind("A-1", "pmv.unwaived")).toHaveLength(1);
    expect(checkHolds(t.store, "A-1", COMMIT)).toBe(false);
    expect((await t.run(waive)).code).toBe(0);
    expect(checkHolds(t.store, "A-1", COMMIT)).toBe(true);
  });

  test("a criterion with no waiver is refused and nothing is written", async () => {
    const t = setup();
    const res = await t.run(unwaive);
    expect(res.code).toBe(2);
    expect(res.err).toContain("nothing was written");
    expect(t.store.eventsOfKind("pmv.unwaived")).toEqual([]);
  });

  test("an Engineer session is refused and nothing is written", async () => {
    const t = setup();
    await t.run(waive);
    t.session("engineer", "eng-1");
    const res = await t.run(unwaive, { DEVD_SESSION_ID: "eng-1" });
    expect(res.code).toBe(2);
    expect(res.err).toContain("only a TL or EM session or the owner may do this");
    expect(t.store.eventsOfKind("pmv.unwaived")).toEqual([]);
    expect(checkHolds(t.store, "A-1", COMMIT)).toBe(true);
  });
});
