/** The send sites of `devd card accept` and `devd card reject`: the answer to a proposal. */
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
import { FakeReviewer } from "../fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../fake-tracker.ts";
import { checkoutDir, tempDir } from "../tmp.ts";
import type { Ran, Row, Site } from "./kit.ts";

const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };
const OLD =
  "# card\n\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: a\nC2 | kind: unit | assert: b\n\n## No real run\n\nThe store and the review run as fakes in the tests.\n";
const NEW = OLD.replace("assert: b\n", "assert: b changed\n");
const secretOf = (sid: string) => `secret-of-${sid}`;

/** A project with an Engineer on A-1 and its TL; the Engineer proposes new text for the card. */
function rig(verdict: "PASS" | "FAIL") {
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
      projects: { p: { repo, connection: "c" } },
      linear: { key_file: keyFile },
    }),
  );
  const clock = new FakeClock(1_000);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const people: {
    session_id: string;
    name: string;
    role: "engineer" | "tl";
    card_id: string | null;
  }[] = [
    { session_id: "eng-1", name: "eng:A-1", role: "engineer", card_id: "A-1" },
    { session_id: "tl-1", name: "tl:p", role: "tl", card_id: null },
  ];
  for (const { session_id, name, role, card_id } of people)
    store.insertSession({
      session_id,
      name,
      role,
      card_id,
      project: "p",
      machine: "m",
      runtime: "claude",
      handle: session_id,
      cwd: "/w",
      status: "running",
      started_at: 1,
      secret_hash: hashSessionSecret(secretOf(session_id)),
    });
  const fake = new FakeTracker([
    { id: "s-todo", name: "Todo" },
    { id: "s-prog", name: "In Progress" },
  ]);
  fake.put("A-1", "In Progress", "card one", OLD, { projectId: "p" });
  const { factory } = fakeFactory({ c: fake });
  const reviewer = new FakeReviewer(() => {
    const message =
      verdict === "PASS" ? "VERDICT: PASS\nfine" : "VERDICT: FAIL\n- [high] bad point";
    return ok({
      message,
      usage: USAGE,
      structured: {
        verdict,
        review_text: message,
        untagged_slow_criteria: [],
        real_run_criteria: [],
        long_wait_criteria: [],
      },
    });
  });
  const bodyFile = join(home, "body.md");
  writeFileSync(bodyFile, NEW);
  const cli = async (who: "eng-1" | "tl-1", argv: readonly string[]) => {
    const deps: CliDeps = {
      clock,
      env: {
        HOME: home,
        DEVD_TEST_LINEAR_KEY: "k",
        DEVD_SESSION_ID: who,
        DEVD_SESSION_SECRET: secretOf(who),
        DEVD_PROJECT: "p",
        ...(who === "eng-1" ? { DEVD_ROLE: "engineer" } : {}),
      },
      cwd: repo,
      out: () => {},
      err: () => {},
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
    return main(["card", ...argv], deps);
  };
  return { cli, store, bodyFile };
}

/** The Engineer proposes; the TL then runs `<verb>` on the proposal. */
async function answered(verdict: "PASS" | "FAIL", verb: string[]): Promise<Ran> {
  const r = rig(verdict);
  const proposed = await r.cli("eng-1", [
    "propose",
    "A-1",
    "--body-file",
    r.bodyFile,
    "--reason",
    "criterion 2 cannot be met",
    "--project",
    "p",
  ]);
  if (proposed !== 0) throw new Error(`propose exited ${proposed}`);
  const id = String(r.store.eventsOfKind("card.proposed").at(-1)?.id);
  const after = r.store.maxMessageId();
  await r.cli("tl-1", [verb[0] ?? "", id, ...verb.slice(1), "--project", "p"]);
  return { store: r.store, after };
}

const row = (kind: string, to: string, state: Row["state"] = "pending"): Row[] => [
  { kind, to, state },
];

export const CARD_SITES: Site[] = [
  {
    id: "cli/card-proposal.ts:acceptAction:card-proposal-accepted",
    rows: row("card-proposal-accepted", "eng:A-1"),
    run: () => answered("PASS", ["accept"]),
  },
  {
    id: "cli/card-proposal.ts:acceptAction:card-proposal-spec-failed",
    rows: row("card-proposal-spec-failed", "tl:p"),
    only: "card-proposal-spec-failed",
    run: () => answered("FAIL", ["accept"]),
  },
  {
    id: "cli/card-proposal.ts:acceptAction:card-proposal-rejected",
    rows: row("card-proposal-rejected", "eng:A-1"),
    only: "card-proposal-rejected",
    run: () => answered("FAIL", ["accept"]),
  },
  {
    id: "cli/card-proposal.ts:rejectAction:card-proposal-rejected",
    rows: row("card-proposal-rejected", "eng:A-1"),
    run: () => answered("PASS", ["reject", "--reason", "keep criterion 2"]),
  },
];
