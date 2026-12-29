/** The send sites of the CLI: a Codex blocker, an EM report to the owner, an owner note. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runBlockDecision } from "../../../src/cli/block-decider.ts";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { recordProposal } from "../../../src/tick/proposal.ts";
import { ran, sequencedTransport } from "../fake-transport.ts";
import { depsFor, run } from "../hq-world.ts";
import { loose } from "../loose.parser.ts";
import { StubRunner } from "../stub-runner.ts";
import { tempDir } from "../tmp.ts";
import { addSession, ID, type Ran, type Row, type Site } from "./kit.ts";

const SECRET = "d4".repeat(32);
const NOW = 5_000;

/** A home with a store on a file and a config; `rows` adds sessions before the command runs. */
function home(config: object = { claude_model: "m", projects: { p1: { repo: "/p" } } }) {
  const dir = tempDir();
  mkdirSync(join(dir, ".devd"), { recursive: true });
  writeFileSync(join(dir, ".devd", "config.json"), JSON.stringify(config));
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(dir, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  return { dir, clock, store: opened.value };
}

const row = (kind: string, to: string, state: Row["state"] = "pending"): Row[] => [
  { kind, to, state },
];

/** The tech lead's note of a decision that the decider passes up: one stored decision of a stand-in model. */
async function deciderNote(proposing = false): Promise<Ran> {
  const h = home({
    claude_model: "m",
    projects: { p1: { repo: "/p" } },
    model_registry: [
      { alias: "w", provider: "anthropic", model: "worker-1" },
      { alias: "d", provider: "anthropic", model: "decider-1" },
    ],
    reviewers: { decision: [{ tool: "claude", model: "d" }] },
  });
  addSession(h.store, { n: 3, name: "tl:p1", role: "tl", card_id: null, project: "p1" });
  addSession(h.store, { n: 1, name: "eng:A-1", card_id: "A-1", project: "p1", launch_model: "w" });
  if (proposing)
    recordProposal(h.store, {
      card: "A-1",
      project: "p1",
      by: ID(1),
      reason: "r",
      title: "t",
      body: "new",
      baseHash: "h",
      diff: "d",
    });
  const ask = proposing
    ? h.store.maxMessageId()
    : h.store.addMessage({
        kind: "session-ask",
        type: "ask",
        from: ID(1),
        to: "tl:p1",
        text: "which way?",
        card_id: "A-1",
      });
  const after = proposing ? ask - 1 : h.store.maxMessageId();
  const answer = {
    outcome: proposing ? "act" : "pass_up",
    next_step: "n",
    why: "w",
    evidence: [],
    affected: [],
    changes: [],
    card_text: "",
    grants: [],
    sure: true,
    wider_reason: "",
    noticed: [],
  };
  await runBlockDecision(
    {
      store: h.store,
      config: Config.parse({
        projects: { p1: { repo: "/p" } },
        model_registry: [
          { alias: "w", provider: "anthropic", model: "worker-1" },
          { alias: "d", provider: "anthropic", model: "decider-1" },
        ],
        reviewers: { decision: [{ tool: "claude", model: "d" }] },
      }),
      home: h.dir,
      reviewer: (o) => ({
        model: o.model,
        readsCheckout: true,
        review: async () => ok({ message: "{}", usage: null, structured: answer, cost_usd: 0.1 }),
      }),
      transport: { exec: async () => err({ kind: "unreachable", detail: "none" }) },
      clock: h.clock,
      logger: new MemoryLogger(h.clock),
      rows: [],
      decisions: null,
      card: { shell: loose<CliDeps>({ env: {} }), review: async () => 1 },
    },
    ask,
    1,
  );
  return { store: h.store, after };
}

export const CLI_SITES: Site[] = [
  {
    id: "cli/block-decider.ts:endProposal:card-proposal-accepted,card-proposal-rejected",
    rows: row("card-proposal-rejected", "eng:A-1"),
    only: "card-proposal-rejected",
    run: () => deciderNote(true),
  },
  {
    id: "cli/block-decider.ts:note:block-decision",
    rows: row("block-decision", "tl:p1"),
    only: "block-decision",
    run: deciderNote,
  },
  {
    id: "cli/done.ts:storeAsk:session-ask",
    only: "session-ask",
    rows: row("session-ask", "tl:p1"),
    run: async (): Promise<Ran> => {
      const h = home();
      addSession(h.store, { n: 3, name: "tl:p1", role: "tl", card_id: null, project: "p1" });
      addSession(h.store, { n: 1, name: "eng:A-1", card_id: "A-1", project: "p1" });
      h.store.setSessionSecretHash(ID(1), hashSessionSecret(SECRET));
      const after = h.store.maxMessageId();
      // The stop that follows the ask needs a session runner; the ask is stored before it.
      const base = depsFor(
        {
          home: h.dir,
          clock: h.clock,
          env: {
            DEVD_SESSION_SECRET: SECRET,
            DEVD_SESSION_ID: ID(1),
            DEVD_ROLE: "engineer",
            DEVD_CARD: "A-1",
          },
        },
        () => {},
        () => {},
      );
      await main(["stuck", "which greeting?", "--cause", "c", "--tried", "t"], {
        ...base,
        runner: () => new StubRunner(),
      });
      return { store: h.store, after };
    },
  },
  {
    id: "cli/done.ts:blockRemoteCodex:session-ask",
    rows: row("session-ask", "owner"),
    run: async (): Promise<Ran> => {
      const h = home();
      addSession(h.store, {
        n: 1,
        name: "eng:A-1",
        card_id: "A-1",
        project: null,
        machine: "worker-a",
        runtime: "remote",
        launch_runner: "codex",
      });
      h.store.setSessionSecretHash(ID(1), hashSessionSecret(SECRET));
      const transport = sequencedTransport(
        [ran(0, JSON.stringify({ result: "stopped", session_id: ID(1) }))],
        h.clock,
        0,
      );
      const after = h.store.maxMessageId();
      const res = await run(["hq", "codex-block", "A-1"], {
        home: h.dir,
        clock: h.clock,
        transport,
        stdin: "which greeting? / Cause: c / Tried: t",
        env: {
          DEVD_SESSION_SECRET: SECRET,
          DEVD_SESSION_ID: ID(1),
          DEVD_ROLE: "engineer",
          DEVD_CARD: "A-1",
        },
      });
      if (res.code !== 0) throw new Error(`codex-block failed: ${res.err}`);
      return { store: h.store, after };
    },
  },
  {
    id: "cli/messages.ts:leadSend:session-answer,session-ask,session-tell",
    only: "session-ask",
    rows: row("session-ask", "owner"),
    run: async (): Promise<Ran> => {
      const h = home();
      addSession(h.store, { n: 2, name: "em", role: "em", card_id: null, project: null });
      h.store.setSessionSecretHash(ID(2), hashSessionSecret("test-secret"));
      const after = h.store.maxMessageId();
      const res = await run(["ask", "lead", "may we spend?"], {
        home: h.dir,
        clock: h.clock,
        env: { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: ID(2) },
      });
      if (res.code !== 0) throw new Error(`ask lead failed: ${res.err}`);
      return { store: h.store, after };
    },
  },
  {
    id: "cli/messages.ts:ownerLocal:owner-line",
    rows: row("owner-line", "em"),
    run: async (): Promise<Ran> => {
      const h = home({});
      const asked = h.store.addMessage({
        kind: "session-ask",
        type: "ask",
        from: "em",
        to: "owner",
        text: "BLOCKED may we spend?",
      });
      const after = h.store.maxMessageId();
      const res = await run(["owner", "close", String(asked), "--note", "yes, go"], {
        home: h.dir,
        clock: h.clock,
      });
      if (res.code !== 0) throw new Error(`owner close failed: ${res.err}`);
      return { store: h.store, after };
    },
  },
];
