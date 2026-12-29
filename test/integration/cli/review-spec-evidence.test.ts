import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { admit } from "../../../src/sessions/admit.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ENTRY = join(import.meta.dir, "../../../src/cli/main.ts");
const PROJECT = "app";
const CARD = LinearId.parse("DEMO-1");
const ENVIRONMENT = "review-sandbox";
const DRAFT =
  "# Fix the display\n\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: pass: it shows the right label.\n";
const SECRET_A = "test-reader-one-abcdef";
const SECRET_B = "test-reader-two-abcdef";
const MARKER = "revision-and-log-details";

const REVIEWER = String.raw`
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
const home = homedir();
const config = JSON.parse(readFileSync(join(home, "runner.json"), "utf8"));
if (process.argv.includes("--version")) { console.log("claude 9.9.9"); process.exit(0); }
const print = (value) => console.log(JSON.stringify(value));
const prompt = await Bun.stdin.text();
if ((config.expectedDecision !== undefined && !prompt.includes(config.expectedDecision)) ||
    (config.excludedDecision !== undefined && prompt.includes(config.excludedDecision)))
  process.exit(26);
if (!prompt.includes("Check the observed failure") ||
    !prompt.includes("Compare a plausible alternative") ||
    !prompt.includes("name the exact permission or artifact"))
  process.exit(24);
if (config.disconnected) {
  print({type: "system", subtype: "init", tools: ["Read", "Grep", "Glob"], mcp_servers: []});
} else {
  const source = config.multi ? "app" : ".";
  if (existsSync(join(source, ".git")) || existsSync("docs/.git") ||
      readFileSync(join(source, "source.md"), "utf8") !== "committed fact" ||
      !prompt.includes("Committed source:")) process.exit(19);
  const path = process.argv[process.argv.indexOf("--mcp-config") + 1];
  if (path.startsWith("{") || (statSync(path).mode & 0o077) !== 0) process.exit(25);
  const settings = JSON.parse(readFileSync(path, "utf8"));
  const { url } = settings.mcpServers.devd_evidence;
  const rpc = async (method, params = {}) => {
    const response = await fetch(url, {
      method: "POST",
      headers: {"content-type": "application/json", accept: "application/json, text/event-stream"},
      body: JSON.stringify({jsonrpc: "2.0", id: 1, method, params}),
    });
    return response.ok ? await response.json() : { status: response.status };
  };
  await rpc("initialize", {protocolVersion:"2025-03-26"});
  const list = await rpc("tools/list");
  const name = list.result.tools[0].name;
  print({
    type: "system", subtype: "init", tools: ["Read", "Grep", "Glob", "mcp__devd_evidence__" + name],
    mcp_servers: [{name: "devd_evidence", status: "connected"}],
  });
  const bad = await rpc("tools/call", {name: "write_configuration", arguments: {}});
  if (bad.error?.code !== -32602) process.exit(20);
  const read = await rpc("tools/call", {
    name, arguments: {operation: "logs", request: config.denied ? "denied-req" : "req-a"},
    _meta: {progressToken: "log-request"},
  });
  const observed = read.result?.content[0].text ?? "";
  if (config.denied && !observed.includes("Permission denied")) process.exit(21);
  if (config.secret && observed.includes(config.secret)) process.exit(22);
  if (config.revoked && (!read.error?.message.includes("binding changed") || observed)) process.exit(23);
}
const verdict = config.denied ? "FAIL" : config.verdict ?? "PASS";
const finding = config.denied
  ? "The request-log permission in review-sandbox was denied for denied-req. The root cause remains unresolved."
  : config.marker;
const text = verdict === "FAIL" ? "VERDICT: FAIL\n- [high] " + finding : "VERDICT: PASS";
print({
  type: "result", result: "done", subtype: "success",
  structured_output: {verdict, review_text: text, real_run_criteria:[1], untagged_slow_criteria:[], long_wait_criteria:[]},
});
`;

test("normal evidence review uses scoped reads and the latest connected verdict for admission", async () => {
  const home = tempDir();
  const devd = join(home, ".devd");
  const bin = join(home, ".local", "bin");
  mkdirSync(devd);
  mkdirSync(bin, { recursive: true });
  const dbPath = join(devd, "devd.db");
  const configPath = join(devd, "config.json");
  const credential = join(home, "role.json");
  const reviewCase = join(home, "runner.json");
  const draft = join(home, "draft.md");
  writeFileSync(draft, DRAFT);
  const script = join(bin, "claude");
  writeFileSync(script, `#!${process.execPath}\n${REVIEWER}`);
  chmodSync(script, 0o755);
  const repo = await GitRepo.create({ "source.md": "committed fact" });
  const docs = await GitRepo.create({ "runbook.md": "scope evidence" });
  // The evidence checkout reads origin: each repo has an origin that holds its commit.
  for (const r of [repo, docs]) {
    const origin = join(tempDir(), "origin.git");
    await r.git(["clone", "-q", "--bare", r.dir, origin]);
    await r.git(["remote", "add", "origin", origin]);
  }
  repo.write("source.md", "uncommitted fact");
  const visits: string[] = [];
  let pending: ReturnType<typeof pauseRead> | undefined;
  function pauseRead() {
    const arrived = Promise.withResolvers<void>();
    const respond = Promise.withResolvers<void>();
    return { arrived, respond };
  }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const role = req.headers.get("authorization") === `Bearer ${SECRET_B}` ? "B" : "A";
      visits.push(`${role} ${req.method} ${url.pathname}${url.search}`);
      if (pending !== undefined) {
        const read = pending;
        pending = undefined;
        read.arrived.resolve();
        await read.respond.promise;
      }
      if (url.searchParams.get("request") === "denied-req")
        return new Response("do not expose upstream body", { status: 403 });
      return Response.json({
        revision: "deployed-r5",
        reference: "req-a",
        observation: `${MARKER} ${role === "A" ? SECRET_A : SECRET_B}`,
      });
    },
  });
  try {
    const origin = `http://127.0.0.1:${server.port}`;
    const configure = (identity: string, target = origin, overlap = false, rounds = 1) => {
      const evidence = { origin: target, credential_file: credential, access_identity: identity };
      const config = {
        projects: {
          [PROJECT]: {
            repo: repo.dir,
            repos: { docs: { path: docs.dir } },
            spec: {
              rounds,
              evidence: {
                [ENVIRONMENT]: evidence,
                ...(overlap ? { "second-sandbox": evidence } : {}),
              },
            },
          },
        },
        reviewers: { spec: [{ tool: "claude" }] },
      };
      writeFileSync(configPath, JSON.stringify(config));
      return config;
    };
    const provision = (identity: string, token: string) => {
      const replacement = join(home, "next-role.json");
      writeFileSync(replacement, JSON.stringify({ access_identity: identity, token }), {
        mode: 0o600,
      });
      renameSync(replacement, credential);
    };
    const review = async (
      scenario: object = {},
      extra: readonly string[] = [],
      caller: Record<string, string> = {},
    ) => {
      writeFileSync(reviewCase, JSON.stringify({ multi: true, ...scenario }));
      return exec({
        cmd: process.execPath,
        args: [ENTRY, "review", "spec", draft, "--card", CARD, "--project", PROJECT, ...extra],
        purpose: "test: normal spec review with a loopback evidence service",
        // hygiene-allow real-deadline: prove the command with real disposable subprocesses.
        timeoutMs: 24_000,
        cwd: docs.dir,
        env: childEnv(home, { DEVD_REVIEW_SPEC_CMD: "/must-not-start-a-scope-bypass", ...caller }),
      });
    };
    const opened = Store.open(dbPath, new FakeClock());
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    try {
      const configA = configure("role-a");
      provision("role-a", SECRET_A);
      store.saveCardText({
        card_id: CARD,
        connection: "local",
        title: "Display",
        description: DRAFT,
        saved_at: 1,
      });
      const admission = (action: "spawn" | "resume", config: typeof configA = configA) =>
        admit(
          action,
          { role: "engineer", card_id: CARD, project: PROJECT },
          { store, config: Config.parse(config) },
        );
      const expectAdmission = (allowed: boolean, config: typeof configA = configA) => {
        // A spawn needs a passed spec review; a resume starts no work and ignores the spec state.
        expect(admission("spawn", config) === null).toBe(allowed);
        expect(admission("resume", config)).toBeNull();
      };

      const callerId = "12345678-1234-4234-9234-123456789abc";
      const sessionSecret = "fixture-project-session";
      store.insertSession({
        session_id: callerId,
        name: `tl:${PROJECT}`,
        role: "tl",
        card_id: null,
        project: PROJECT,
        machine: "hq",
        runtime: "claude",
        handle: callerId,
        cwd: docs.dir,
        status: "running",
        started_at: 1,
        secret_hash: hashSessionSecret(sessionSecret),
      });
      const caller = { DEVD_SESSION_ID: callerId, DEVD_ROLE: "tl" };
      const badIdentity = await review({}, [], { ...caller, DEVD_SESSION_SECRET: "wrong" });
      expect(badIdentity.exitCode).toBe(2);
      expect(badIdentity.stderr).toContain("DEVD_SESSION_SECRET does not match");
      expect(store.latestSpecEvidenceAttempt(CARD)).toBeNull();
      expect(visits).toEqual([]);
      const authenticated = { ...caller, DEVD_SESSION_SECRET: sessionSecret };
      writeFileSync(draft, `Repo: unauthorized\n\n${DRAFT}`);
      const unbound = await review({}, [], authenticated);
      expect(unbound.exitCode).toBe(2);
      expect(unbound.stderr).toContain("repo unauthorized is outside the authorized project");
      expect(store.latestSpecEvidenceAttempt(CARD)).toBeNull();
      expect(visits).toEqual([]);
      writeFileSync(draft, DRAFT);
      const first = await review({}, [], authenticated);
      expect(first.exitCode).toBe(0);
      expect(first.stderr).toContain("saved private evidence to ");
      expectAdmission(true);
      const prior = store.latestSpecEvidenceAttempt(CARD);
      expect(prior?.review_round).toBe(1);
      store.appendEvent("spec.evidence-attempted", {
        card: CARD,
        project: PROJECT,
        draft_sha256: prior?.draft_sha256 ?? null,
      });
      expectAdmission(true);

      const disconnected = await review({ disconnected: true });
      expect(disconnected.exitCode).toBe(1);
      expect(disconnected.stderr).toContain("not connected and discovered");
      expectAdmission(false);
      expect(store.latestSpecEvidenceAttempt(CARD)?.review_round).toBeNull();
      expect(store.specReviewsForCard(CARD)).toHaveLength(1);

      const restored = await review();
      expect(restored.exitCode).toBe(0);
      expectAdmission(true);
      const stable = store.latestSpecEvidenceAttempt(CARD);
      const configB = configure("role-b");
      expectAdmission(false, configB);
      expect(store.latestSpecEvidenceAttempt(CARD)).toEqual(stable);
      const mismatch = await review();
      expect(mismatch.stderr).toContain("does not match the configured evidence access identity");
      expect(visits).toEqual([
        "A GET /review-sandbox/logs?request=req-a",
        "A GET /review-sandbox/logs?request=req-a",
      ]);

      provision("role-b", SECRET_B);
      const accepted = await review({ secret: SECRET_B });
      expect(accepted.exitCode).toBe(0);
      expectAdmission(true, configB);
      const proof = join(
        devd,
        "spec-evidence",
        `${CARD}-${store.latestSpecEvidenceAttempt(CARD)?.id}.json`,
      );
      expect(statSync(proof).mode & 0o777).toBe(0o600);
      const proofText = readFileSync(proof, "utf8");
      expect(proofText).not.toContain(SECRET_B);
      expect(JSON.parse(proofText).reads).toEqual([
        {
          operation: "logs",
          status: "ok",
          request: "req-a",
          revision: "deployed-r5",
          reference: "req-a",
          observation: `${MARKER} [redacted]`,
        },
      ]);

      configure("role-b", origin, true);
      const oldEnv = ["--evidence-env", ENVIRONMENT];
      const newEnv = ["--evidence-env", "second-sandbox"];
      const read = pauseRead();
      pending = read;
      const older = review({ verdict: "FAIL", marker: MARKER }, oldEnv);
      await Promise.race([read.arrived.promise, older.then((out) => Promise.reject(out.stderr))]);
      const newRead = pauseRead();
      try {
        const before = store.specReviewsForCard(CARD).length;
        pending = newRead;
        const newer = review({ secret: SECRET_B }, newEnv);
        await Promise.race([
          newRead.arrived.promise,
          newer.then((out) => Promise.reject(out.stderr)),
        ]);
        read.respond.resolve();
        const superseded = await older;
        expect(superseded.exitCode).toBe(1);
        expect(superseded.stderr).toContain("superseded");
        expect(store.specReviewsForCard(CARD)).toHaveLength(before);
        newRead.respond.resolve();
        const verdict = await newer;
        expect(verdict.exitCode).toBe(0);
        expect(store.specReviewsForCard(CARD)).toHaveLength(before + 1);
        expect(store.latestSpecEvidenceAttempt(CARD)?.environment).toBe("second-sandbox");
      } finally {
        read.respond.resolve();
        newRead.respond.resolve();
      }

      const pendingConfig = pauseRead();
      pending = pendingConfig;
      const priorAccount = review({ revoked: true }, oldEnv);
      await Promise.race([
        pendingConfig.arrived.promise,
        priorAccount.then((out) => Promise.reject(out.stderr)),
      ]);
      try {
        const before = store.specReviewsForCard(CARD).length;
        configure("role-a", origin, true);
        provision("role-a", SECRET_A);
        pendingConfig.respond.resolve();
        const revoked = await priorAccount;
        expect(revoked.exitCode).toBe(1);
        expect(revoked.stderr).toContain("not connected and discovered");
        expect(store.specReviewsForCard(CARD)).toHaveLength(before);
        expect(store.latestSpecEvidenceAttempt(CARD)?.review_round).toBeNull();
        expect(visits.at(-1)).toBe("B GET /review-sandbox/logs?request=req-a");
      } finally {
        pendingConfig.respond.resolve();
      }

      configure("role-b");
      provision("role-b", SECRET_B);
      const output = join(home, "output.txt");
      writeFileSync(output, "previous", { mode: 0o644 });
      const current = await review({ secret: SECRET_B }, ["--out", output]);
      expect(current.exitCode).toBe(0);
      expect(statSync(output).mode & 0o777).toBe(0o600);
      const blockedDraft = DRAFT.replace("none\n", "- Which renderer should this use?\n");
      writeFileSync(draft, blockedDraft);
      const beforeLocalRefusal = store.specReviewsForCard(CARD).length;
      const visitsBeforeLocalRefusal = visits.length;
      const localRefusal = await review();
      expect(localRefusal.exitCode).toBe(2);
      expect(localRefusal.stderr).toContain("VERDICT: FAIL");
      expect(store.specReviewsForCard(CARD)).toHaveLength(beforeLocalRefusal);
      expect(visits).toHaveLength(visitsBeforeLocalRefusal);
      writeFileSync(draft, DRAFT);
      configure("role-b", origin, true, 3);
      const failing = await review({ secret: SECRET_B, denied: true }, oldEnv);
      expect(failing.exitCode).toBe(1);
      expect(failing.stdout).toContain("request-log permission in review-sandbox");
      expect(failing.stdout).toContain("root cause remains unresolved");
      expect(store.specReviewsForCard(CARD).at(-1)?.reply).not.toContain("denied-req");
      expectAdmission(false, configB);

      const capRead = pauseRead();
      pending = capRead;
      const inFlight = review({}, oldEnv);
      await Promise.race([
        capRead.arrived.promise,
        inFlight.then((out) => Promise.reject(out.stderr)),
      ]);
      try {
        const before = store.specReviewsForCard(CARD).length;
        configure("role-b", origin, true, 1);
        capRead.respond.resolve();
        const lost = await inFlight;
        expect(lost.exitCode).toBe(1);
        expect(store.specReviewsForCard(CARD)).toHaveLength(before);
        expect(store.latestSpecEvidenceAttempt(CARD)?.review_round).toBeNull();
      } finally {
        capRead.respond.resolve();
      }

      const capped = await review({}, oldEnv, authenticated);
      expect(capped.exitCode).not.toBe(0);
      expect(store.eventsOfKind("spec.cap-noticed").at(-1)?.data.card).toBe(CARD);
      const decision = "Use the documented renderer from this environment.";
      const decided = await exec({
        cmd: process.execPath,
        args: [
          ENTRY,
          "review",
          "spec-decide",
          CARD,
          "--choice",
          "waive",
          "--finding",
          "E1",
          "--reason",
          decision,
        ],
        purpose: "test: resolve the evidence review cap through its authorized command",
        // hygiene-allow real-deadline: prove the command with a real disposable subprocess.
        timeoutMs: 24_000,
        cwd: repo.dir,
        env: childEnv(home, authenticated),
      });
      expect(decided.exitCode).toBe(0);
      const restarted = await review(
        { expectedDecision: decision, excludedDecision: "denied-req" },
        oldEnv,
      );
      expect(restarted.exitCode).toBe(0);
      const firstScopeRound = store.specReviewsForCard(CARD).at(-1)?.round;
      const otherScope = await review({ excludedDecision: decision }, newEnv);
      expect(otherScope.exitCode).toBe(0);
      const secondScopeRound = store.specReviewsForCard(CARD).at(-1)?.round;
      if (firstScopeRound === undefined || secondScopeRound === undefined)
        throw new Error("expected stored verdicts in both scopes");
      const decisions: readonly [number, number, string][] = [
        [firstScopeRound, 801, "split"],
        [secondScopeRound, 802, "waive"],
      ];
      for (const [after, message, choice] of decisions) {
        store.appendEvent("spec.cap-noticed", { card: CARD, message, after_round: after });
        store.appendEvent("spec.decision", {
          card: CARD,
          notice: message,
          choice,
          reason: decision,
        });
      }
      // The decision command keeps the stored state in step with the event; this test wrote the events.
      store.applySpecDecision(CARD, "split");
      const beforeSplit = store.latestSpecEvidenceAttempt(CARD);
      const sameAfterSplit = await review({}, oldEnv);
      expect(sameAfterSplit.exitCode).toBe(1);
      expect(sameAfterSplit.stderr).toContain("refused spec-unchanged");
      expect(store.latestSpecEvidenceAttempt(CARD)).toEqual(beforeSplit);

      expect(visits.every((visit) => visit.includes(" GET "))).toBe(true);
      expect(readFileSync(join(devd, "devd.log"), "utf8")).not.toContain(SECRET_B);

      const invalid = configure("role-b", `${origin}/other-deployment`);
      expect(Config.safeParse(invalid).success).toBe(false);
      const wrongPath = await review();
      expect(wrongPath.exitCode).toBe(2);
      expect(wrongPath.stderr).toContain("bare HTTPS origin");

      const mixed = configure("role-b");
      writeFileSync(
        configPath,
        JSON.stringify({
          ...mixed,
          connections: {
            demo: {
              kind: "linear",
              workspace: "demo",
              team: "DEMO",
              api_key_env: "TEST_MISSING_KEY",
              states: {
                ready: "Todo",
                in_progress: "In Progress",
                in_review: "In Review",
                done: "Done",
              },
            },
          },
          projects: { ...mixed.projects, legacy: { repo: repo.dir, connection: "demo" } },
        }),
      );
      const override = join(home, "local-review");
      writeFileSync(override, "#!/bin/sh\nprintf '%s\\n' 'VERDICT: PASS'\n", { mode: 0o700 });
      const legacyReview = (card: string) =>
        exec({
          cmd: process.execPath,
          args: [ENTRY, "review", "spec", draft, "--card", card, "--project", "legacy"],
          purpose: "test: review a local legacy draft without a tracker key",
          // hygiene-allow real-deadline: prove the command with a real disposable subprocess.
          timeoutMs: 24_000,
          cwd: repo.dir,
          env: childEnv(home, { DEVD_REVIEW_SPEC_CMD: override }),
        });
      expect((await legacyReview("LOCAL-1")).exitCode).toBe(0);
      expect((await legacyReview("DEMO-42")).exitCode).toBe(2);
    } finally {
      store.close();
    }
  } finally {
    server.stop(true);
  }
}, 75_000);
