/** A card that the symptom check reopened is closed by a TL override with a reason; no other hold is. */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

const BODY = "# card\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: a\n";
const KEY = "FAKE-1";
const COMMIT = "a".repeat(40);

type Who = "tl-p";

function rig() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const repo = checkoutDir();
  mkdirSync(join(repo, ".devd"));
  writeFileSync(
    join(repo, ".devd", "config.json"),
    JSON.stringify({ lint: ["true"], test: ["true"], test_report: "junit.xml" }),
  );
  const keyFile = join(home, "linear.key");
  writeFileSync(keyFile, "k\n");
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      connections: {
        c: {
          kind: "linear",
          workspace: "w",
          team: "FAKE",
          api_key_env: "DEVD_TEST_LINEAR_KEY",
          states: {
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
      projects: { p: { repo, connection: "c" } },
      linear: { key_file: keyFile },
    }),
  );
  const clock = new FakeClock(1_000);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const add = (id: Who, role: "tl" | "engineer", verifier: boolean) =>
    store.insertSession({
      session_id: id,
      name: role === "tl" ? "tl:p" : `eng:${id}`,
      role,
      card_id: role === "engineer" ? `w_${id}` : null,
      project: "p",
      machine: "m",
      runtime: "claude",
      handle: id,
      cwd: "/w",
      status: "running",
      started_at: 1,
      secret_hash: hashSessionSecret(`s-${id}`),
      ...(verifier ? { verifier: true } : {}),
    });
  add("tl-p", "tl", false);
  const fake = new FakeTracker([
    { id: "s-back", name: "Backlog", type: "backlog" },
    { id: "s-todo", name: "Todo" },
    { id: "s-prog", name: "In Progress" },
    { id: "s-done", name: "Done", type: "completed" },
    { id: "s-canc", name: "Canceled", type: "canceled" },
  ]);
  fake.put("FAKE-1", "Backlog", "other card", BODY);
  const { factory } = fakeFactory({ c: fake });
  const bodyFile = join(home, "body.md");
  writeFileSync(bodyFile, BODY);
  async function cli(who: Who, argv: readonly string[]) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env: {
        HOME: home,
        DEVD_TEST_LINEAR_KEY: "k",
        DEVD_SESSION_ID: who,
        DEVD_SESSION_SECRET: `s-${who}`,
        DEVD_PROJECT: "p",
        ...(who === "tl-p" ? {} : { DEVD_ROLE: "engineer" }),
      },
      cwd: repo,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: factory,
      reviewer: () => {
        throw new Error("never");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("never");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("never");
      },
      readStdin: async () => "",
    };
    return { code: await main(["card", ...argv], deps), out, err };
  }
  return { cli, store, fake };
}

/** A landed card that the symptom check moved back to Todo, or one that a person moved there. */
function reopened(r: ReturnType<typeof rig>, cause: string) {
  r.fake.put("FAKE-1", "Todo", "card", BODY);
  r.store.appendEvent("card.landed", { card: KEY, connection: "c", commit: COMMIT });
  r.store.recordLanding(CardId.parse(KEY), COMMIT);
  r.store.appendEvent("card.symptom-checked", {
    card: KEY,
    result: "not-fell",
    before: 1,
    after: 2,
  });
  r.store.appendEvent("card.moved", {
    card: KEY,
    state: "todo",
    from: "done",
    cause,
  });
}

const MOVE = ["move", "FAKE-1", "done", "--project", "p"];
const doneMoves = (s: Store) => s.eventsOfKind("card.moved").filter((e) => e.data.state === "done");

test("a symptom-reopened card is closed by the override and its reason", async () => {
  const r = rig();
  reopened(r, "symptom-unfallen");
  const res = await r.cli("tl-p", [...MOVE, "--override", "--reason", "false positive"]);
  const out = process.env.SYMPTOM_OVERRIDE_OUT ?? join(tempDir(), "out.txt");
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `exit ${res.code}\n${res.out}${res.err}`);
  expect(res.code).toBe(0);
  expect(res.out).toContain("Done");
  expect(r.store.eventsOfKind("card.override")).toHaveLength(1);
  expect(doneMoves(r.store)).toHaveLength(1);
});

test("without a reason it is refused and the card stays", async () => {
  const r = rig();
  reopened(r, "symptom-unfallen");
  const res = await r.cli("tl-p", [...MOVE, "--override"]);
  expect(res.code).not.toBe(0);
  const plain = await r.cli("tl-p", MOVE);
  expect(plain.code).not.toBe(0);
  expect(r.store.eventsOfKind("card.override")).toHaveLength(0);
  expect(doneMoves(r.store)).toHaveLength(0);
});

test("a card reopened for another cause is still refused", async () => {
  const r = rig();
  reopened(r, "card move");
  const res = await r.cli("tl-p", [...MOVE, "--override", "--reason", "x"]);
  expect(res.code).not.toBe(0);
  expect(doneMoves(r.store)).toHaveLength(0);
});
