import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { realDeps } from "../../helpers/env.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const card = CardId.parse("A-1");
const revision = "a".repeat(40);
const secret = "test-secret";
const attempt = { environment: "stage-test", request: "carousel-17", step: "hydrate", revision };
const REFUSAL = "the verifier needs a configured staging proof tool and access on headquarters";

function fixture(secretFile: boolean) {
  const home = tempDir();
  const marker = join(home, "tool-ran");
  const tool = join(home, "log-test");
  const outcome = '{"kind":"supported","cause":"upstream rate limit","transient":true}';
  writeFileSync(
    tool,
    `#!/bin/sh
printf '%s' "$DEVD_VERIFIER_STAGING_SECRET_FILE" > "${marker}"
printf '{"attempt":{"environment":"stage-test","step":"hydrate","revision":"${revision}","request":"carousel-17"},"logReference":"%s","outcome":${outcome}}\\n' "$2"
`,
    { mode: 0o700 },
  );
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
  // The proof tool is a real subprocess, so its deadline needs the real clock of realDeps.
  const { clock } = realDeps({});
  const opened = Store.open(join(devd, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.appendEvent("card.landed", { card, connection: "p", seq: 1, commit: revision, repos: [] });
  const landing = store.newestLanding(card);
  if (landing === null) throw new Error("missing fixture landing");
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
    attempt: { ...attempt, nextCheck: "inspect hydration inputs" },
  });
  const unavailable = (): never => {
    throw new Error("unexpected dependency");
  };
  async function observe() {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      env: {
        HOME: home,
        DEVD_SESSION_ID: "verifier",
        DEVD_SESSION_SECRET: secret,
        PATH: "/usr/bin:/bin",
      },
      cwd: home,
      clock,
      out: (value) => {
        out += value;
      },
      err: (value) => {
        err += value;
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
      ["staging", "observe", card, String(incident), "log-test", "matched-log"],
      deps,
    );
    return { code, out, err };
  }
  return { store, observe, marker, home };
}

test("a config without secret_file refuses the log tool and never runs it", async () => {
  const { store, observe, marker } = fixture(false);
  try {
    const result = await observe();
    expect(result.code).not.toBe(0);
    expect(result.err).toContain(REFUSAL);
    expect(existsSync(marker)).toBe(false);
    expect(store.eventsOfKind("staging.observation")).toHaveLength(0);
  } finally {
    store.close();
  }
});

test("a config with secret_file runs the log tool and records the observation", async () => {
  const { store, observe, marker, home } = fixture(true);
  try {
    const result = await observe();
    expect(result).toMatchObject({ code: 0 });
    expect(readFileSync(marker, "utf8")).toBe(home);
    expect(store.eventsOfKind("staging.observation")).toHaveLength(1);
  } finally {
    store.close();
  }
});
