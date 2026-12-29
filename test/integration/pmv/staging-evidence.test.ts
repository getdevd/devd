import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const card = CardId.parse("A-1");
const revision = "a".repeat(40);
const secret = "test-secret";
const attempt = { environment: "stage-test", request: "carousel-17", step: "hydrate", revision };
function proofTool(home: string) {
  const tool = join(home, "log-test");
  const logDirectory = join(home, "logs");
  const deployed = join(logDirectory, revision);
  mkdirSync(deployed, { recursive: true });
  const logs = {
    "other-log": "unrelated-42|provider_429|provider_429|product",
    "ambiguous-log": "carousel-17|worker_failed|provider_429|missing",
    "matched-log": "carousel-17|provider_429|provider_429|product",
  };
  for (const [reference, record] of Object.entries(logs))
    writeFileSync(join(logDirectory, reference), `stage-test|hydrate|${revision}|${record}\n`);
  writeFileSync(
    join(deployed, "hydrate"),
    '#!/bin/sh\nif [ "$1" = missing ]; then printf missing_product; exit; fi\nif [ "$2" = 429 ]; then printf provider_429; fi\n',
    { mode: 0o700 },
  );
  writeFileSync(
    tool,
    `#!/bin/sh
set -eu
[ "$1" = staging-evidence ] || exit 2
dir="$DEVD_VERIFIER_STAGING_SECRET_FILE"
IFS='|' read -r environment step revision request terminal hypothesis payload < "$dir/$2"
observed=$("$dir/$revision/hydrate" "$payload" 429)
if [ "$observed" = "$hypothesis" ] && [ "$terminal" = "$hypothesis" ]; then
  detail='{"kind":"supported","cause":"upstream rate limit","transient":true}'
else
  detail=$(printf '{"kind":"ambiguous","codeReference":"hydrate:%s","nextCheck":"inspect %s in hydration input"}' "$revision" "$observed")
fi
printf '{"attempt":{"environment":"%s","step":"%s","revision":"%s","request":"%s"},"logReference":"%s","outcome":%s}\n' "$environment" "$step" "$revision" "$request" "$2" "$detail"
`,
    { mode: 0o700 },
  );
  return { tool, logDirectory };
}

function seedSessions(store: Store, home: string, executorOnline: boolean) {
  const sessions: (Pick<NewSession, "session_id" | "name" | "role" | "card_id" | "project"> & {
    verifier?: true;
  })[] = [
    {
      session_id: "verifier",
      name: "ver:A-1",
      role: "engineer",
      card_id: card,
      project: "p",
      verifier: true,
    },
    { session_id: "executor", name: "eng:A-1", role: "engineer", card_id: card, project: "p" },
    { session_id: "manager", name: "em", role: "em", card_id: null, project: null },
    { session_id: "lead", name: "tl:p", role: "tl", card_id: null, project: "p" },
    { session_id: "outsider", name: "tl:q", role: "tl", card_id: null, project: "q" },
  ];
  for (const session of sessions) {
    if (!executorOnline && session.session_id === "executor") continue;
    store.insertSession({
      ...session,
      machine: "hq",
      runtime: "fake",
      handle: session.session_id,
      cwd: home,
      status: "running",
      started_at: 1,
      secret_hash: hashSessionSecret(secret),
    });
  }
}

function fixture(executorOnline = true) {
  const home = tempDir();
  const { tool, logDirectory } = proofTool(home);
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
          verifier_staging: { secret_file: logDirectory, proof_tools: ["log-test"] },
        },
      },
    }),
  );
  writeFileSync(
    join(home, "attempt.json"),
    JSON.stringify({ ...attempt, nextCheck: "inspect hydration inputs" }),
  );
  const clock = new FakeClock(5_000);
  const opened = Store.open(join(devd, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.appendEvent("card.landed", { card, connection: "p", seq: 1, commit: revision, repos: [] });
  const seq = store.newestLanding(card)?.seq;
  if (seq === undefined) throw new Error("missing fixture landing");
  store.appendEvent("verify.started", {
    card,
    commit: revision,
    seq,
    round: 1,
    session: "verifier",
  });
  seedSessions(store, home, executorOnline);
  const unavailable = (): never => {
    throw new Error("unexpected dependency");
  };
  async function runWithStdin(id: string, stdin: string, ...argv: string[]) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      env: {
        HOME: home,
        ...(id === "owner" ? {} : { DEVD_SESSION_ID: id, DEVD_SESSION_SECRET: secret }),
        DEVD_VERIFIER_STAGING_SECRET_FILE: logDirectory,
        PATH: "/usr/bin:/bin",
        DEVD_VERIFIER_STAGING_PROOF_TOOLS: '["log-test"]',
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
      readStdin: async () => stdin,
    };
    const code = await main(argv, deps);
    return { code, out, err };
  }
  // An EM tell to the owner or the lead must carry an owner kind; these tests are about staging.
  const run = (id: string, ...argv: string[]) =>
    runWithStdin(
      id,
      "",
      ...(id === "manager" && argv[0] === "tell" && (argv[1] === "owner" || argv[1] === "lead")
        ? [...argv, "--kind", "owner-finding"]
        : argv),
    );
  return { store, run, runWithStdin };
}

function idFrom(result: { code: number; out: string; err: string }): string {
  expect(result).toMatchObject({ code: 0 });
  const id = result.out.match(/^(?:incident|evidence|queued) ([1-9][0-9]*)/m)?.[1];
  expect(id).toBeDefined();
  return id ?? "";
}

test("ordinary owner reports and executor delivery require staging evidence for the failed attempt", async () => {
  const { run, runWithStdin, store } = fixture();
  try {
    expect((await run("executor", "staging", "failed", card, "attempt.json")).code).not.toBe(0);
    const incident = idFrom(await run("verifier", "staging", "failed", card, "attempt.json"));
    const forged = JSON.stringify({
      card,
      incident: Number(incident),
      observation: {
        attempt,
        logReference: "forged-log",
        outcome: { kind: "supported", cause: "forged", transient: true },
      },
    });
    expect((await runWithStdin("verifier", forged, "staging", "failed-stdin")).code).not.toBe(0);
    expect((await runWithStdin("verifier", forged, "staging", "record-stdin")).code).not.toBe(0);
    expect(store.eventsOfKind("staging.observation")).toHaveLength(0);
    const flags = ["--incident", incident];
    const observe = (log: string) =>
      run("verifier", "staging", "observe", card, incident, "log-test", log);
    const retry = (...evidence: string[]) =>
      run(
        "lead",
        "tell",
        "eng:A-1",
        "Retry to see whether upstream recovered",
        ...flags,
        ...evidence,
      );
    expect(await observe("other-log")).toMatchObject({
      code: 1,
      err: expect.stringContaining("different environment, request, step or revision"),
    });
    const unknown = idFrom(
      await run(
        "manager",
        "tell",
        "owner",
        "SUMMARY A-1 staging failed due to unrelated upstream rate limit",
      ),
    );
    expect(store.getMessage(Number(unknown))?.text).toBe(
      `SUMMARY A-1 staging failed due to unrelated upstream rate limit\nIncident ${incident}.`,
    );
    expect((await retry()).code).not.toBe(0);
    expect(
      (await run("lead", "tell", "eng:A-1", "Repeat the staging check for the failed request."))
        .code,
    ).not.toBe(0);
    const control = idFrom(
      await run("manager", "tell", "owner", "SUMMARY unrelated routine update", "--card", "A-2"),
    );
    expect(store.getMessage(Number(control))?.text).toBe("SUMMARY unrelated routine update");

    const ambiguous = ["--evidence", idFrom(await observe("ambiguous-log"))];
    const discrepancy = idFrom(
      await run("manager", "tell", "lead", "Staging update", ...flags, ...ambiguous),
    );
    expect(store.getMessage(Number(discrepancy))?.text).toBe(
      `SUMMARY\nStaging update\nIncident ${incident}, evidence ${ambiguous[1]}.`,
    );
    expect((await retry(...ambiguous)).code).not.toBe(0);
    expect(store.messagesOf(["executor", "eng:A-1"])).toHaveLength(0);
    const diagnostic = idFrom(
      await run("lead", "tell", "eng:A-1", "Do not retry staging. Inspect the failed request log."),
    );
    expect(store.getMessage(Number(diagnostic))?.text).toContain("Diagnostic only");
    expect((await run("executor", "staging", "receipt", diagnostic)).code).not.toBe(0);

    const matched = ["--evidence", idFrom(await observe("matched-log"))];
    const otherIncident = idFrom(await run("verifier", "staging", "failed", card, "attempt.json"));
    for (const recipient of ["owner", "lead"]) {
      expect(
        await run(
          "manager",
          "tell",
          recipient,
          "SUMMARY Staging update",
          "--incident",
          otherIncident,
          ...matched,
        ),
      ).toMatchObject({ code: 1, err: expect.stringContaining("does not belong") });
    }
    expect((await retry(...matched)).code).not.toBe(0);
    const supported = idFrom(
      await run("manager", "tell", "owner", "SUMMARY Staging update", ...flags, ...matched),
    );
    expect(store.getMessage(Number(supported))?.text).toBe(
      `SUMMARY Staging update\nIncident ${incident}, evidence ${matched[1]}.`,
    );
    expect(await run("owner", "inbox", "--json")).toMatchObject({
      code: 0,
      out: expect.stringContaining("Staging update"),
    });
    const dispatched = idFrom(await retry(...matched));
    expect(store.messagesOf(["executor"])).toHaveLength(1);
    expect(await run("executor", "inbox", "--json")).toMatchObject({
      code: 0,
      out: expect.stringContaining("Authorized staging retry"),
    });
    expect(await run("executor", "staging", "receipt", dispatched)).toMatchObject({
      code: 0,
      out: expect.stringContaining("carousel-17"),
    });
    expect((await run("lead", "staging", "receipt", dispatched)).code).not.toBe(0);
  } finally {
    store.close();
  }
});

test("the ordinary owner send cannot deliver a free-text cause for an active staging incident", async () => {
  const { run, store } = fixture();
  try {
    const landing = store.newestLanding(card);
    if (landing === null) throw new Error("missing fixture landing");
    store.appendEvent("staging.failure", {
      card,
      project: "p",
      landing: landing.seq,
      attempt: { ...attempt, nextCheck: "inspect hydration inputs" },
    });
    const sent = idFrom(
      await run(
        "manager",
        "tell",
        "owner",
        "SUMMARY: A-1 staging failed due to upstream rate limits",
      ),
    );
    expect(store.getMessage(Number(sent))?.text).toStartWith(
      "SUMMARY: A-1 staging failed due to upstream rate limits\nIncident ",
    );
  } finally {
    store.close();
  }
});

test("dispatch uses the failed request identity and preserves unrelated work", async () => {
  const { run, store } = fixture();
  try {
    idFrom(await run("verifier", "staging", "failed", card, "attempt.json"));
    expect(
      (await run("lead", "tell", "eng:A-1", "Run the failed carousel-17 check again.")).code,
    ).not.toBe(0);
    expect(
      (await run("outsider", "tell", "eng:A-1", "Inspect the staging failure.")).code,
    ).not.toBe(0);
    expect((await run("lead", "tell", "eng:A-1", "Give it another go.")).code).not.toBe(0);
    expect(store.messagesOf(["executor", "eng:A-1"])).toHaveLength(0);
    const unnamed = idFrom(
      await run("manager", "tell", "owner", "SUMMARY It was throttled upstream."),
    );
    expect(store.getMessage(Number(unnamed))?.text).toBe("SUMMARY It was throttled upstream.");
    expect(
      await run("lead", "tell", "eng:A-1", "Give it another go.", "--kind", "local-work"),
    ).toMatchObject({ code: 1, err: expect.stringContaining("structured action") });
    const unrelated = idFrom(
      await run("lead", "tell", "eng:A-1", "verify", "--kind", "local-work"),
    );
    expect(store.getMessage(Number(unrelated))?.text).toContain(
      "Run the card's local verification checks.",
    );
  } finally {
    store.close();
  }
});

test("the team lead can queue a diagnostic while the staging executor is offline", async () => {
  const { run, store } = fixture(false);
  try {
    idFrom(await run("verifier", "staging", "failed", card, "attempt.json"));
    expect((await run("lead", "tell", "eng:A-1", "Repeat the staging check.")).code).not.toBe(0);
    const diagnostic = idFrom(await run("lead", "tell", "eng:A-1", "Inspect the staging failure."));
    expect(store.getMessage(Number(diagnostic))).toMatchObject({
      to_addr: "eng:A-1",
      text: expect.stringContaining("Diagnostic only"),
    });
  } finally {
    store.close();
  }
});

test("an answer to an executor's staging investigation cannot dispatch an unsupported retry", async () => {
  const { run, store } = fixture();
  try {
    idFrom(await run("verifier", "staging", "failed", card, "attempt.json"));
    const question = idFrom(
      await run("executor", "ask", "tl", "Which staging log should I check?"),
    );
    expect(await run("lead", "answer", question, "Give it another go.")).toMatchObject({
      code: 1,
      err: expect.stringContaining("requires matching transient evidence"),
    });
    const received = () =>
      store.messagesOf(["executor"]).filter((message) => message.to_addr === "executor");
    expect(received()).toHaveLength(0);
    expect(await run("lead", "answer", question, "Inspect the failed request log.")).toMatchObject({
      code: 0,
    });
    expect(received()[0]?.text).toContain("Diagnostic only");
  } finally {
    store.close();
  }
});

test("an unknown staging cause with long identifiers fits the ordinary owner route", async () => {
  const { run, store } = fixture();
  try {
    const landing = store.newestLanding(card);
    if (landing === null) throw new Error("missing fixture landing");
    const oversized = {
      environment: "e".repeat(160),
      request: "r".repeat(160),
      step: "s".repeat(160),
      revision,
    };
    const incident = store.appendEvent("staging.failure", {
      card,
      project: "p",
      landing: landing.seq,
      attempt: { ...oversized, nextCheck: `Inspect hydration inputs ${"x".repeat(210)}` },
    });
    const report = idFrom(
      await run("manager", "tell", "owner", "SUMMARY Failure", "--incident", String(incident)),
    );
    const text = store.getMessage(Number(report))?.text ?? "";
    expect(text.length).toBeLessThanOrEqual(400);
    expect(text).toBe(`SUMMARY Failure\nIncident ${incident}.`);
    expect(text).toContain(`Incident ${incident}.`);
    const evidence = store.appendEvent("staging.observation", {
      card,
      incident,
      observation: {
        attempt: oversized,
        logReference: "l".repeat(160),
        outcome: {
          kind: "ambiguous",
          codeReference: "c".repeat(160),
          nextCheck: `Inspect missing product ${"x".repeat(210)}`,
        },
      },
    });
    const ambiguous = idFrom(
      await run(
        "manager",
        "tell",
        "owner",
        "SUMMARY Failure",
        "--incident",
        String(incident),
        "--evidence",
        String(evidence),
      ),
    );
    const ambiguousText = store.getMessage(Number(ambiguous))?.text ?? "";
    expect(ambiguousText.length).toBeLessThanOrEqual(400);
    expect(ambiguousText).toContain(`Incident ${incident}, evidence ${evidence}.`);
  } finally {
    store.close();
  }
});
