import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cardCommand } from "../../../src/cli/card.ts";
import type { SpecReview } from "../../../src/cli/card-proposal.ts";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { getProposal } from "../../../src/tick/proposal.ts";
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

type Who = "eng-1" | "eng-2" | "tl-1" | "tl-q" | "em-1" | "owner";

function rig(evidence = false) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const repo = checkoutDir();
  mkdirSync(join(repo, ".devd"));
  writeFileSync(
    join(repo, ".devd", "config.json"),
    JSON.stringify({ lint: ["true"], test: ["true"], test_report: "junit.xml" }),
  );
  const target = {
    origin: "https://evidence.example.org",
    credential_file: join(home, "absent-credential.json"),
    access_identity: "spec-reader",
  };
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
      projects: {
        p: {
          repo,
          connection: "c",
          ...(evidence ? { spec: { evidence: { staging: target, sandbox: target } } } : {}),
        },
        q: { repo, connection: "c" },
      },
      linear: { key_file: keyFile },
    }),
  );
  const clock = new FakeClock(1_000);
  const dbPath = join(home, ".devd", "devd.db");
  const opened = Store.open(dbPath, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const sessions: [string, string, "engineer" | "tl" | "em", string | null, string][] = [
    ["eng-1", "eng:w_A-1", "engineer", "w_A-1", "p"],
    ["eng-2", "eng:w_A-2", "engineer", "w_A-2", "p"],
    ["tl-1", "tl:p", "tl", null, "p"],
    ["tl-q", "tl:q", "tl", null, "q"],
    ["em-1", "em", "em", null, "p"],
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
    { id: "s-todo", name: "Todo" },
    { id: "s-prog", name: "In Progress" },
  ]);
  fake.put("A-1", "In Progress", "card one", OLD, { projectId: "p" });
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
  async function cli(who: Who, argv: readonly string[], review?: SpecReview) {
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
    const code =
      review === undefined
        ? await main(["card", ...argv], deps)
        : await cardCommand(argv, deps, review);
    return { code, out, err };
  }
  const propose = (who: Who, card = "A-1", reason = "criterion 2 cannot be met") =>
    cli(who, ["propose", card, "--body-file", bodyFile, "--reason", reason, "--project", "p"]);
  const inbox = (to: string) => store.pendingMessages([to]);
  const text = () => fake.descriptions.get("A-1");
  const proposalId = () => store.eventsOfKind("card.proposed").at(-1)?.id ?? -1;
  return {
    cli,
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

describe("devd card propose", () => {
  test("stores the proposal and sends one ask with the diff, the reason and the id; the card is unchanged", async () => {
    const r = rig();
    const res = await r.propose("eng-1");
    expect(res.code).toBe(0);
    const id = r.proposalId();
    expect(id).toBeGreaterThan(0);
    const asks = r.inbox("tl:p");
    expect(asks).toHaveLength(1);
    expect(asks[0]?.type).toBe("ask");
    expect(asks[0]?.text).toContain(`Proposal id: ${id}`);
    expect(asks[0]?.text).toContain("criterion 2 cannot be met");
    expect(asks[0]?.text).toContain("- C2 | kind: unit | assert: b");
    expect(asks[0]?.text).toContain("+ C2 | kind: unit | assert: b changed");
    expect(r.text()).toBe(OLD);
  });

  test("another Engineer and a TL are refused, and nothing is stored", async () => {
    const r = rig();
    const others: Who[] = ["eng-2", "tl-1"];
    for (const who of others) {
      const res = await r.propose(who);
      expect(res.code).not.toBe(0);
    }
    expect(r.store.eventsOfKind("card.proposed")).toHaveLength(0);
    expect(r.inbox("tl:p")).toHaveLength(0);
    expect(r.text()).toBe(OLD);
  });
});

describe("devd card accept", () => {
  test("only a TL of the project, an EM or the owner may accept; the card's Engineer and another are refused", async () => {
    const r = rig();
    await r.propose("eng-1");
    const id = String(r.proposalId());
    const refused: Who[] = ["eng-1", "eng-2", "tl-q"];
    for (const who of refused) {
      const res = await r.cli(who, ["accept", id, "--project", "p"]);
      expect(res.code).not.toBe(0);
    }
    expect(r.text()).toBe(OLD);
    expect(r.reviewer.prompts).toHaveLength(0);
    expect((await r.cli("em-1", ["accept", id, "--project", "p"])).code).toBe(0);
    expect(r.text()).toBe(NEW);
  });

  test("a passing review applies the edit after one spec review, and the Engineer gets one message and no stop", async () => {
    const r = rig();
    await r.propose("eng-1");
    const id = String(r.proposalId());
    const res = await r.cli("tl-1", ["accept", id, "--project", "p"]);
    expect(res.code).toBe(0);
    expect(r.text()).toBe(NEW);
    expect(r.reviewer.prompts).toHaveLength(1);
    const told = r.inbox("eng:w_A-1");
    expect(told).toHaveLength(1);
    expect(told[0]?.text).toContain("The criteria changed; continue on the new text");
    expect(told[0]?.text).toContain("+ C2 | kind: unit | assert: b changed");
    expect(r.store.getSession("eng-1")?.status).toBe("running");
  });

  test("a failing review keeps the old text: one message to the TL, none to the Engineer", async () => {
    const r = rig();
    await r.propose("eng-1");
    const before = r.inbox("tl:p").length;
    r.setVerdict("FAIL");
    const res = await r.cli("tl-1", ["accept", String(r.proposalId()), "--project", "p"]);
    expect(res.code).not.toBe(0);
    expect(r.text()).toBe(OLD);
    expect(r.inbox("tl:p")).toHaveLength(before + 1);
    expect(r.inbox("tl:p").at(-1)?.text).toContain("bad point");
    expect(r.inbox("eng:w_A-1")).toHaveLength(0);
  });

  test("an evidence proposal can choose the environment and can retry an input or setup refusal", async () => {
    const r = rig(true);
    await r.propose("eng-1");
    const id = r.proposalId();
    const argv = ["accept", String(id), "--project", "p"];
    const unspecified = await r.cli("tl-1", argv);
    expect(unspecified.err).toContain("select a configured --evidence-env for p");
    expect(getProposal(r.store, id)?.status).toBe("open");
    const selected = await r.cli("tl-1", [...argv, "--evidence-env", "sandbox"]);
    expect(selected.err).not.toContain("select a configured --evidence-env");
    expect(selected.err).toContain("review input or connection");
    expect(getProposal(r.store, id)?.status).toBe("open");
    expect(r.text()).toBe(OLD);
    expect(r.reviewer.prompts).toHaveLength(0);
  });

  test("a stored evidence failure closes a proposal even when the verdict was not printed", async () => {
    const r = rig(true);
    await r.propose("eng-1");
    const id = r.proposalId();
    const result = await r.cli(
      "tl-1",
      ["accept", String(id), "--project", "p", "--evidence-env", "sandbox"],
      async (_args, _config, _home, deps, record) => {
        record("FAIL");
        deps.out("- [high] Restricted details of the diagnosis.\n");
        return 1;
      },
    );
    expect(result.code).toBe(1);
    expect(result.err).toContain("failed: the text of w_A-1 is unchanged");
    expect(getProposal(r.store, id)?.status).toBe("spec-failed");
    expect(r.text()).toBe(OLD);
    expect(r.inbox("tl:p").at(-1)?.text).toContain("authorized evidence reviewer");
    expect(r.inbox("tl:p").at(-1)?.text).not.toContain("Restricted details");
  });

  test("a proposal made on older text is refused, and the edited text stays", async () => {
    const r = rig();
    await r.propose("eng-1");
    const edited = `${OLD}\nA note.\n`;
    r.fake.descriptions.set("A-1", edited);
    const res = await r.cli("tl-1", ["accept", String(r.proposalId()), "--project", "p"]);
    expect(res.code).not.toBe(0);
    expect(r.text()).toBe(edited);
    expect(r.reviewer.prompts).toHaveLength(0);
    expect(r.inbox("eng:w_A-1")).toHaveLength(0);
  });

  test("an edit made during the spec review is not overwritten", async () => {
    const r = rig();
    await r.propose("eng-1");
    const edited = `${OLD}\nA note.\n`;
    const answer = r.reviewer.respond;
    r.reviewer.respond = (prompt) => {
      r.fake.descriptions.set("A-1", edited);
      return answer(prompt);
    };
    const res = await r.cli("tl-1", ["accept", String(r.proposalId()), "--project", "p"]);
    expect(res.code).not.toBe(0);
    expect(r.text()).toBe(edited);
    expect(r.inbox("eng:w_A-1")).toHaveLength(0);
  });

  test("a proposal that is not open is refused: accept after reject, and a second accept", async () => {
    const r = rig();
    await r.propose("eng-1");
    const id = String(r.proposalId());
    expect((await r.cli("tl-1", ["reject", id, "--reason", "no", "--project", "p"])).code).toBe(0);
    expect((await r.cli("tl-1", ["accept", id, "--project", "p"])).code).not.toBe(0);
    expect(r.text()).toBe(OLD);
    const r2 = rig();
    await r2.propose("eng-1");
    const id2 = String(r2.proposalId());
    expect((await r2.cli("tl-1", ["accept", id2, "--project", "p"])).code).toBe(0);
    expect((await r2.cli("tl-1", ["accept", id2, "--project", "p"])).code).not.toBe(0);
    expect(r2.reviewer.prompts).toHaveLength(1);
    expect(r2.inbox("eng:w_A-1")).toHaveLength(1);
  });
});

describe("devd card reject", () => {
  test("sends the reason to the Engineer once, leaves the text, and closes the proposal", async () => {
    const r = rig();
    await r.propose("eng-1");
    const id = r.proposalId();
    const res = await r.cli("tl-1", [
      "reject",
      String(id),
      "--reason",
      "keep criterion 2",
      "--project",
      "p",
    ]);
    expect(res.code).toBe(0);
    const told = r.inbox("eng:w_A-1");
    expect(told).toHaveLength(1);
    expect(told[0]?.text).toContain("keep criterion 2");
    expect(r.text()).toBe(OLD);
    expect(r.store.eventsOfKind("card.proposal-closed").map((e) => e.data.status)).toEqual([
      "rejected",
    ]);
    const again = await r.cli("tl-1", ["reject", String(id), "--reason", "x", "--project", "p"]);
    expect(again.code).not.toBe(0);
    expect(r.inbox("eng:w_A-1")).toHaveLength(1);
  });

  test("the card's Engineer may not reject its own proposal", async () => {
    const r = rig();
    await r.propose("eng-1");
    const res = await r.cli("eng-1", [
      "reject",
      String(r.proposalId()),
      "--reason",
      "x",
      "--project",
      "p",
    ]);
    expect(res.code).not.toBe(0);
    expect(r.store.eventsOfKind("card.proposal-closed")).toHaveLength(0);
  });
});
