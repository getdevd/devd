import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import type { RunRequest } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { claudeLaunch } from "../../../src/sessions/claude/launch.ts";
import { codexLaunch } from "../../../src/sessions/codex/launch.ts";
import { macosLaunch } from "../../../src/sessions/macos/launch.ts";
import {
  type SessionSpec,
  type SessionTarget,
  VERIFIER_STAGING_PROOF_TOOLS,
  VERIFIER_STAGING_SECRET_FILE,
} from "../../../src/sessions/runner.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ENGINEER: SessionTarget = { role: "engineer", card: LinearId.parse("A-1") };
const VERIFIER: SessionTarget = { ...ENGINEER, verifier: true };

function spec(target: SessionTarget, verifierStaging: SessionSpec["verifierStaging"]): SessionSpec {
  return {
    target,
    cwd: "/repo/.devd/worktrees/A-1",
    rolePromptFile: "/home/u/.devd/roles/engineer.md",
    firstMessage: "Start card A-1.",
    env: { HOME: "/home/u", PATH: "/usr/bin:/bin" },
    tools: { mcpServers: {}, allowedTools: [] },
    verifierStaging,
  };
}

test("the session environment holds the file path only when secret_file is set", () => {
  const options = {
    sessionId: "0b6c2a51-6d1e-4b8e-9a43-2f7c1d2e9f10",
    model: "m",
    roleInstructions: "r",
  };
  for (const launch of [claudeLaunch, codexLaunch, macosLaunch]) {
    for (const target of [VERIFIER, ENGINEER]) {
      const without = launch(spec(target, { proof_tools: ["staging-log"] }), options);
      expect(without.env[VERIFIER_STAGING_PROOF_TOOLS]).toBe('["staging-log"]');
      expect(without.env[VERIFIER_STAGING_SECRET_FILE]).toBeUndefined();
      const withFile = launch(
        spec(target, { secret_file: "/staging/sign-in", proof_tools: ["staging-log"] }),
        options,
      );
      expect(withFile.env[VERIFIER_STAGING_PROOF_TOOLS]).toBe('["staging-log"]');
      expect(withFile.env[VERIFIER_STAGING_SECRET_FILE]).toBe("/staging/sign-in");
    }
  }
});

const card = CardId.parse("A-1");
const revision = "a".repeat(40);
const secret = "test-secret";
const REFUSAL = "the verifier needs a configured staging proof tool and access on headquarters";

async function observe(secretFile: boolean) {
  const home = tempDir();
  const tool = join(home, "log-test");
  writeFileSync(tool, "#!/bin/sh\n", { mode: 0o700 });
  const devd = join(home, ".devd");
  mkdirSync(devd);
  writeFileSync(
    join(devd, "config.json"),
    JSON.stringify({
      claude_model: "m",
      machines: { hq: { slots: 5 } },
      projects: {
        p: {
          repo: home,
          verifier_staging: {
            ...(secretFile ? { secret_file: home } : {}),
            proof_tools: ["log-test"],
          },
        },
      },
    }),
  );
  const clock = new FakeClock(5_000);
  const opened = Store.open(join(devd, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  try {
    store.appendEvent("card.landed", {
      card,
      connection: "p",
      seq: 1,
      commit: revision,
      repos: [],
    });
    const landing = store.newestLanding(card);
    if (landing === null) throw new Error("missing landing");
    store.appendEvent("verify.started", {
      card,
      commit: revision,
      seq: landing.seq,
      round: 1,
      session: "verifier",
    });
    store.insertSession({
      session_id: "verifier",
      verifier: true,
      name: "ver:A-1",
      role: "engineer",
      card_id: card,
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: "verifier",
      cwd: home,
      status: "running",
      started_at: 1,
      secret_hash: hashSessionSecret(secret),
    });
    const incident = store.appendEvent("staging.failure", {
      card,
      project: "p",
      landing: landing.seq,
      attempt: { environment: "e", step: "s", revision, request: "r", nextCheck: "look" },
    });
    let err = "";
    const requests: RunRequest[] = [];
    const unavailable = (): never => {
      throw new Error("unexpected dependency");
    };
    const deps: CliDeps = {
      env: {
        HOME: home,
        DEVD_SESSION_ID: "verifier",
        DEVD_SESSION_SECRET: secret,
        PATH: "/usr/bin:/bin",
      },
      cwd: home,
      clock,
      out: () => {},
      err: (value) => {
        err += value;
      },
      exec: async (request) => {
        requests.push(request);
        return {
          ok: true,
          value: {
            pid: 1,
            exitCode: 0,
            signal: null,
            timedOut: false,
            durationMs: 1,
            stdout: JSON.stringify({
              attempt: { environment: "e", step: "s", revision, request: "r" },
              logReference: "ref",
              outcome: { kind: "supported", cause: "c", transient: true },
            }),
            stderr: "",
            truncated: false,
          },
        };
      },
      which: (name) => (name === "log-test" ? tool : null),
      tracker: fakeFactory({}).factory,
      reviewer: unavailable,
      runner: unavailable,
      codeHost: unavailable,
      git: unavailable,
      verifyResults: storedVerifyResults,
      readStdin: async () => "",
    };
    const code = await main(
      ["staging", "observe", card, String(incident), "log-test", "ref"],
      deps,
    );
    return { code, err, requests, home };
  } finally {
    store.close();
  }
}

test("the HQ log command refuses without secret_file and passes it when set", async () => {
  const without = await observe(false);
  expect(without.code).not.toBe(0);
  expect(without.err).toContain(REFUSAL);
  expect(without.requests).toHaveLength(0);
  const withFile = await observe(true);
  expect(withFile.code).toBe(0);
  expect(withFile.requests).toHaveLength(1);
  expect(withFile.requests[0]?.env?.[VERIFIER_STAGING_SECRET_FILE]).toBe(withFile.home);
});
