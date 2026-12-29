import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

const KEY = "k";
const OLD = "# card\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: a\n";
const NEW = "# card\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: b\n";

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
      projects: { p: { repo, connection: "c" } },
      linear: { key_file: keyFile },
    }),
  );
  const clock = new FakeClock(1_000);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession({
    session_id: "eng-1",
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "m",
    runtime: "claude",
    handle: "eng-1",
    cwd: "/w",
    status: "running",
    started_at: 1,
    secret_hash: hashSessionSecret("sec"),
  });
  const fake = new FakeTracker([
    { id: "s-todo", name: "Todo" },
    { id: "s-prog", name: "In Progress" },
  ]);
  fake.put("A-1", "In Progress", "card one", OLD, { projectId: "p" });
  const reviewer = new FakeReviewer(() => {
    throw new Error("never");
  });
  // Messages and events count apart: ten earlier messages make the two numbers differ.
  for (let i = 0; i < 10; i++)
    store.addDevdMessage({
      kind: "card-proposal",
      type: "message",
      from: "devd",
      to: "tl:p",
      text: "x",
    });
  const { factory } = fakeFactory({ c: fake });
  const bodyFile = join(home, "body.md");
  writeFileSync(bodyFile, NEW);
  async function cli(argv: readonly string[]) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env: {
        HOME: home,
        DEVD_TEST_LINEAR_KEY: KEY,
        DEVD_SESSION_ID: "eng-1",
        DEVD_SESSION_SECRET: "sec",
        DEVD_PROJECT: "p",
        DEVD_ROLE: "engineer",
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
    const code = await main(argv, deps);
    return { code, out, err };
  }
  const propose = () =>
    cli(["card", "propose", "A-1", "--body-file", bodyFile, "--reason", "r", "--project", "p"]);
  return { cli, propose, store };
}

test("a reply wait on a number that is no ask is refused and stores no wait", async () => {
  const r = rig();
  const res = await r.cli(["waiting", "x", "--until", "reply:99999"]);
  expect(res.code).toBe(1);
  expect(res.err).toContain("not an ask");
  expect(r.store.getSession("eng-1")?.wait_reason ?? null).toBeNull();
});

test("a reply wait on a proposal number names the ask of the proposal", async () => {
  const r = rig();
  const p = await r.propose();
  expect(p.err).toBe("");
  expect(p.code).toBe(0);
  const proposal = r.store.eventsOfKind("card.proposed").at(-1)?.id ?? -1;
  const ask = r.store.pendingMessages(["tl:p"]).at(-1)?.id ?? -1;
  expect(ask).not.toBe(proposal);
  const res = await r.cli(["waiting", "x", "--until", `reply:${proposal}`]);
  expect(res.code).toBe(1);
  expect(res.err).toContain(`use --until reply:${ask}`);
  expect(r.store.getSession("eng-1")?.wait_reason ?? null).toBeNull();
  const ok = await r.cli(["waiting", "x", "--until", `reply:${ask}`]);
  expect(ok.code).toBe(0);
  expect(r.store.getSession("eng-1")?.wait_until).toBe(`reply:${ask}`);
});

test("devd card propose prints a wait command that names the ask, and it is taken", async () => {
  const r = rig();
  const res = await r.propose();
  expect(res.code).toBe(0);
  const proposal = r.store.eventsOfKind("card.proposed").at(-1)?.id ?? -1;
  const ask = r.store.pendingMessages(["tl:p"]).at(-1)?.id ?? -1;
  expect(ask).not.toBe(proposal);
  const line = res.out.split("\n").find((l) => l.includes("devd waiting"));
  const m = line?.match(/devd waiting "([^"]+)" --until (reply:\d+)$/);
  expect(m?.[2]).toBe(`reply:${ask}`);
  const run = await r.cli(["waiting", m?.[1] ?? "", "--until", m?.[2] ?? ""]);
  expect(run.code).toBe(0);
  expect(r.store.getSession("eng-1")?.wait_until).toBe(`reply:${ask}`);
});

test("an earlier ask whose reason quotes a later proposal id does not change the ask that is named", async () => {
  const r = rig();
  const quoted = Array.from({ length: 200 }, (_, n) => `see Proposal id: ${n + 1}.`).join("\n");
  const decoy = r.store.addDevdMessage({
    kind: "card-proposal",
    type: "ask",
    from: "eng:A-1",
    to: "tl:p",
    text: `eng-1 proposes a change to the text of A-1. Proposal id: 9999.\nReason: ${quoted}\n`,
  });
  const res = await r.propose();
  expect(res.code).toBe(0);
  const proposal = r.store.eventsOfKind("card.proposed").at(-1)?.id ?? -1;
  const ask = r.store.pendingMessages(["tl:p"]).at(-1)?.id ?? -1;
  expect(ask).toBeGreaterThan(decoy);
  const refused = await r.cli(["waiting", "x", "--until", `reply:${proposal}`]);
  expect(refused.code).toBe(1);
  expect(refused.err).toContain(`use --until reply:${ask}`);
});
