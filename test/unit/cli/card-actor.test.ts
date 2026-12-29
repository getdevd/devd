import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };
const KEY = "k";
const OLD =
  "# card\n\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: a\nC2 | kind: unit | assert: b\n\n## No real run\n\nThe store and the review run as fakes in the tests.\n";
const NEW =
  "# card\n\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: a\nC2 | kind: unit | assert: b changed\n\n## No real run\n\nThe store and the review run as fakes in the tests.\n";
const secretOf = (sid: string) => `secret-of-${sid}`;

type Who = "eng-1" | "eng-2" | "tl-1" | "tl-q" | "em-1" | "pl-1" | "owner";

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
  writeFileSync(keyFile, `${KEY}\n`);
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      connections: {
        c: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "DEVD_TEST_LINEAR_KEY",
          states: {
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
      projects: { p: { repo, connection: "c" }, q: { repo, connection: "c" } },
      linear: { key_file: keyFile },
    }),
  );
  const clock = new FakeClock(1_000);
  const dbPath = join(home, ".devd", "devd.db");
  const opened = Store.open(dbPath, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const sessions: [string, string, "engineer" | "tl" | "em" | "planner", string | null, string][] =
    [
      ["eng-1", "eng:A-1", "engineer", "w_A-1", "p"],
      ["eng-2", "eng:A-2", "engineer", "w_A-2", "p"],
      ["tl-1", "tl:p", "tl", null, "p"],
      ["tl-q", "tl:q", "tl", null, "q"],
      ["em-1", "em", "em", null, "p"],
      ["pl-1", "planner", "planner", null, "p"],
    ];
  for (const [session_id, name, role, card_id, project] of sessions)
    store.insertSession({
      session_id,
      name,
      role,
      card_id,
      project,
      machine: "m",
      runtime: "claude",
      handle: session_id,
      cwd: "/w",
      status: "running",
      started_at: 1,
      secret_hash: hashSessionSecret(secretOf(session_id)),
    });
  const fake = new FakeTracker([
    { id: "s-back", name: "Backlog", type: "backlog" },
    { id: "s-todo", name: "Todo" },
    { id: "s-prog", name: "In Progress" },
  ]);
  fake.put("A-1", "In Progress", "card one", OLD);
  const { factory } = fakeFactory({ c: fake });
  let verdict: "PASS" | "FAIL" = "PASS";
  const reviewer = new FakeReviewer(() => {
    const message =
      verdict === "PASS" ? "VERDICT: PASS\nfine" : "VERDICT: FAIL\n- [high] bad point";
    const structured = {
      verdict,
      review_text: message,
      untagged_slow_criteria: [],
      real_run_criteria: [],
      long_wait_criteria: [],
    };
    return ok({ message, usage: USAGE, structured });
  });
  const bodyFile = join(home, "body.md");
  writeFileSync(bodyFile, NEW);
  async function cli(who: Who, argv: readonly string[]) {
    let out = "";
    let err = "";
    const env: Record<string, string> = { HOME: home, DEVD_TEST_LINEAR_KEY: KEY };
    if (who !== "owner") {
      env.DEVD_SESSION_ID = who;
      env.DEVD_SESSION_SECRET = secretOf(who);
      env.DEVD_PROJECT = who === "tl-q" ? "q" : "p";
      if (who.startsWith("eng")) env.DEVD_ROLE = "engineer";
    }
    const deps: CliDeps = {
      clock,
      env,
      cwd: repo,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: factory,
      reviewer: reviewer.factory(),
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
  const create = (who: Who, extra: string[] = []) =>
    cli(who, [
      "create",
      "New card",
      "--body-file",
      bodyFile,
      "--type",
      "bug",
      "--priority",
      "low",
      "--project",
      "p",
      ...extra,
    ]);
  const propose = (who: Who, card = "A-1", reason = "criterion 2 cannot be met") =>
    cli(who, ["propose", card, "--body-file", bodyFile, "--reason", reason, "--project", "p"]);
  const inbox = (to: string) => store.pendingMessages([to]);
  const text = () => fake.descriptions.get("A-1");
  const proposalId = () => store.eventsOfKind("card.proposed").at(-1)?.id ?? -1;
  return {
    create,
    cli,
    bodyFile,
    propose,
    inbox,
    text,
    proposalId,
    store,
    reviewer,
    fake,
    setVerdict: (v: "PASS" | "FAIL") => {
      verdict = v;
    },
  };
}

const revs = (r: ReturnType<typeof rig>) => r.store.eventsOfKind("card.text-rev");

describe("the actor of a card text edit", () => {
  test("a TL edit stores its actor, session and command; a call with no session stores unknown", async () => {
    const r = rig();
    expect(
      (await r.cli("tl-1", ["edit", "A-1", "--body-file", r.bodyFile, "--project", "p"])).code,
    ).toBe(0);
    expect(revs(r).at(-1)?.data).toMatchObject({
      actor: "tl:p",
      session: "tl-1",
      command: "card edit",
    });
    writeFileSync(r.bodyFile, `${NEW}\nmore\n`);
    const none = await r.cli("owner", ["edit", "A-1", "--body-file", r.bodyFile, "--project", "p"]);
    expect(none.code).toBe(0);
    expect(revs(r).at(-1)?.data).toMatchObject({ actor: "unknown", session: null });
  });

  test("an accepted proposal stores the proposer and the accepter from the sessions", async () => {
    const r = rig();
    await r.propose("eng-1", "A-1", "eng:A-9 proposes this text");
    const res = await r.cli("tl-1", ["accept", String(r.proposalId()), "--project", "p"]);
    expect(res.code).toBe(0);
    expect(revs(r).at(-1)?.data).toMatchObject({
      proposer: "eng:w_A-1",
      accepter: "tl:p",
      command: "card accept",
    });
  });
});

describe("the actor of a card creation", () => {
  test("a planner and a TL create cards with their own actor and source", async () => {
    const r = rig();
    const pl = await r.create("pl-1");
    expect(pl.err).toBe("");
    expect(pl.code).toBe(0);
    expect((await r.create("tl-1")).code).toBe(0);
    const [a, b] = r.store.eventsOfKind("card.created");
    expect(a?.data).toMatchObject({ actor: "planner", source: "planner", session: "pl-1" });
    expect(b?.data).toMatchObject({ actor: "tl:p", source: "TL follow-up" });
  });

  test("an actor flag is refused and no card is created", async () => {
    const r = rig();
    const res = await r.create("tl-1", ["--actor", "em"]);
    expect(res.code).not.toBe(0);
    expect(r.store.eventsOfKind("card.created")).toHaveLength(0);
  });
});
