/**
 * A real verifier session on a local stack: a landed card with a post-deploy criterion and a
 * proof file, a verifier started by `devd spawn engineer --verifier`, and a real model that
 * reads its first message and reports through the real `devd pmv report`. Not part of
 * `bun test`: it calls the model and spends money, so it runs only on purpose:
 *
 *   DEVD_LIVE=1 bun test test/live/verifier-real-run.live.ts
 *
 * The run keeps its transcript in `$DEVD_LIVE_OUT` (default: a folder in the test's temp dir),
 * and the test reads it: the first user message holds `devd pmv report` and the criterion
 * text and not "Start work on card", and the store holds one verdict for the card.
 */
import { beforeAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { hashSessionSecret } from "../../src/sessions/secret.ts";
import { exec, REPO_ROOT } from "../helpers/cli.ts";
import { criterionRecord } from "../helpers/criteria.ts";
import { engineerRepo } from "../helpers/engineer-repo.ts";
import { tempDir } from "../helpers/tmp.ts";

// Setup, ship, the model run (540 s deadline), the events read (60 s deadline) and cleanup.
const TEST_MS = 720_000;

const MODEL = "claude-sonnet-5-5";
const BUDGET_USD = "0.8";

beforeAll(() => {
  if (process.env.DEVD_LIVE !== "1") throw new Error("a live test: set DEVD_LIVE=1 to run it");
});

test(
  "a real verifier gets the verifier message and stores one verdict",
  async () => {
    const out = process.env.DEVD_LIVE_OUT ?? join(tempDir(), "out");
    mkdirSync(out, { recursive: true });
    const proof = join(out, "proof", "ready.txt");
    mkdirSync(dirname(proof), { recursive: true });
    writeFileSync(proof, "ready\n");
    const t = await engineerRepo();
    const criterion = `[post-deploy] The proof file holds the word ready.\n   pass: \`cat ${proof}\` prints ready.\n   output: ${join(out, "evidence.txt")}`;
    t.tracker.put(
      "A-1",
      "Todo",
      "Proof file",
      `It runs.\n\n## Acceptance criteria\n${criterionRecord(1, criterion)}`,
    );
    t.approveSpec("A-1");
    expect((await t.spawn("A-1")).code).toBe(0);
    await t.commit("A-1", "a.txt", "a\n", "Add a file");
    await t.shipMerged("A-1", { pmv: false });
    expect((await t.cli(["stop", "eng:A-1"])).code).toBe(0);
    const res = await t.cli(["spawn", "engineer", "--card", "A-1", "--verifier"]);
    expect(res.err).toBe("");
    const spec = t.runner.specs.at(-1);
    if (spec === undefined) throw new Error("no verifier started");
    const row = t.db((s) => s.sessionsNamed("eng:A-1")).at(-1);
    if (row === undefined) throw new Error("no verifier row");
    const secret = "live-secret";
    t.runner.setSecret(row.session_id, secret);
    const commit = t.db((s) => s.newestLanding("A-1")?.commit ?? null);
    t.db((s) =>
      s.appendEvent("verify.started", {
        card: "A-1",
        commit,
        round: 1,
        seq: 1,
        session: row.session_id,
      }),
    );
    const raw = await import("bun:sqlite");
    const db = new raw.Database(t.dbPath, { strict: true });
    db.run("UPDATE sessions SET secret_hash = ? WHERE session_id = ?", [
      hashSessionSecret(secret),
      row.session_id,
    ]);
    db.close();

    // `devd` for the model: the real CLI of this checkout, on the home of the local stack.
    const bin = join(out, "bin");
    mkdirSync(bin, { recursive: true });
    const shim = join(bin, "devd");
    writeFileSync(
      shim,
      `#!/bin/sh\nHOME=${t.repo.home} exec bun ${join(REPO_ROOT, "src/cli/main.ts")} "$@"\n`,
    );
    chmodSync(shim, 0o755);
    const base = t.repo.env();
    const env: Record<string, string> = {
      ...base,
      HOME: homedir(),
      PATH: `${bin}:${base.PATH ?? ""}`,
      DEVD_CARD: "A-1",
      DEVD_WORKTREE: spec.cwd,
      DEVD_SESSION_ID: row.session_id,
      DEVD_SESSION_SECRET: secret,
      DEVD_ROLE: "engineer",
    };
    const claude = process.env.DEVD_LIVE_CLAUDE ?? join(homedir(), ".local/bin/claude");
    const ran = await exec({
      cmd: claude,
      args: [
        "-p",
        "--model",
        MODEL,
        "--output-format",
        "stream-json",
        "--verbose",
        "--no-session-persistence",
        "--max-budget-usd",
        BUDGET_USD,
        "--system-prompt",
        readFileSync(spec.rolePromptFile, "utf8"),
        "--tools",
        "Bash,Read,Write",
        "--allowedTools",
        "Bash(devd:*),Bash(cat:*),Bash(ls:*),Bash(mkdir:*),Bash(echo:*),Bash(mktemp:*),Read,Write",
        "--",
        spec.firstMessage,
      ],
      purpose: "test: real verifier session",
      timeoutMs: 540_000,
      cwd: spec.cwd,
      env,
    });
    writeFileSync(join(out, "transcript.jsonl"), ran.stdout);
    writeFileSync(join(out, "first-message.txt"), spec.firstMessage);

    expect(spec.firstMessage).toContain("devd pmv report");
    expect(spec.firstMessage).toContain("The proof file holds the word ready.");
    expect(spec.firstMessage).not.toContain("Start work on card");
    expect(ran.stdout).toContain("devd pmv report");
    const verdicts = new raw.Database(t.dbPath, { strict: true, readonly: true });
    const stored = verdicts.query("SELECT verdict FROM pmv_verdicts WHERE card_id = 'A-1'").all();
    verdicts.close();
    expect(stored).toHaveLength(1);
    const events = await exec({
      cmd: shim,
      args: ["events", "--kind", "pmv.verdict", "--since", "1h", "--json"],
      purpose: "test: read the verdict events",
      timeoutMs: 60_000,
      env,
    });
    writeFileSync(join(out, "events.json"), events.stdout);
    const listed: { payload: { card?: string } }[] = JSON.parse(events.stdout);
    expect(listed.filter((e) => e.payload.card === "A-1")).toHaveLength(1);
  },
  TEST_MS,
);
