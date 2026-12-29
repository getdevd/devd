/**
 * Where no tech lead can exist (`chief_of_staff.alone`), the chief of staff answers a staging ask
 * of the card's executor with the same incident checks as a tech lead.
 */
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

type Seat = Pick<NewSession, "session_id" | "name" | "role" | "card_id" | "project"> & {
  verifier?: true;
};

function proofTool(home: string) {
  const tool = join(home, "log-test");
  const logDirectory = join(home, "logs");
  mkdirSync(join(logDirectory, revision), { recursive: true });
  const logs = {
    "matched-log": "carousel-17|provider_429|provider_429|product",
    "other-log": "unrelated-42|provider_429|provider_429|product",
  };
  for (const [reference, record] of Object.entries(logs))
    writeFileSync(join(logDirectory, reference), `stage-test|hydrate|${revision}|${record}\n`);
  writeFileSync(
    join(logDirectory, revision, "hydrate"),
    '#!/bin/sh\nif [ "$2" = 429 ]; then printf provider_429; fi\n',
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
  detail='{"kind":"ambiguous","codeReference":"hydrate","nextCheck":"inspect"}'
fi
printf '{"attempt":{"environment":"%s","step":"%s","revision":"%s","request":"%s"},"logReference":"%s","outcome":%s}\\n' "$environment" "$step" "$revision" "$request" "$2" "$detail"
`,
    { mode: 0o700 },
  );
  return { tool, logDirectory };
}

/** A home where `alone` sets chief_of_staff.alone; `seats` are the sessions beside the verifier. */
function fixture(alone: boolean, seats: readonly Seat[]) {
  const home = tempDir();
  const { tool, logDirectory } = proofTool(home);
  const devd = join(home, ".devd");
  mkdirSync(devd);
  const project = {
    repo: home,
    verifier_staging: { secret_file: logDirectory, proof_tools: ["log-test"] },
  };
  writeFileSync(
    join(devd, "config.json"),
    JSON.stringify({
      claude_model: "m",
      machines: { hq: { slots: 5 } },
      chief_of_staff: { alone },
      projects: { p: project, q: { ...project } },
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
  const all: Seat[] = [
    {
      session_id: "verifier",
      name: "ver:A-1",
      role: "engineer",
      card_id: card,
      project: "p",
      verifier: true,
    },
    { session_id: "executor", name: "eng:A-1", role: "engineer", card_id: card, project: "p" },
    ...seats,
  ];
  for (const seat of all)
    store.insertSession({
      ...seat,
      machine: "hq",
      runtime: "fake",
      handle: seat.session_id,
      cwd: home,
      status: "running",
      started_at: 1,
      secret_hash: hashSessionSecret(secret),
    });
  const unavailable = (): never => {
    throw new Error("unexpected dependency");
  };
  async function run(id: string, ...argv: string[]) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      env: {
        HOME: home,
        DEVD_SESSION_ID: id,
        DEVD_SESSION_SECRET: secret,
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
      readStdin: async () => "",
    };
    const code = await main(argv, deps);
    return { code, out, err };
  }
  return { store, run };
}

const em: Seat = { session_id: "manager", name: "em", role: "em", card_id: null, project: null };
const lead: Seat = { session_id: "lead", name: "tl:p", role: "tl", card_id: null, project: "p" };

function idFrom(result: { code: number; out: string; err: string }): string {
  expect(result).toMatchObject({ code: 0 });
  const id = result.out.match(/^(?:incident|evidence|queued) ([1-9][0-9]*)/m)?.[1];
  expect(id).toBeDefined();
  return id ?? "";
}

type World = ReturnType<typeof fixture>;

/** A failed attempt with matching transient evidence cited to the owner, and the executor's ask. */
async function incidentWithAsk({ run }: World) {
  const incident = idFrom(await run("verifier", "staging", "failed", card, "attempt.json"));
  const evidence = idFrom(
    await run("verifier", "staging", "observe", card, incident, "log-test", "matched-log"),
  );
  const flags = ["--incident", incident, "--evidence", evidence];
  const report = await run(
    "manager",
    "tell",
    "owner",
    "SUMMARY Staging update",
    ...flags,
    "--kind",
    "owner-finding",
  );
  expect(report.code).toBe(0);
  const ask = idFrom(await run("executor", "ask", "em", "Staging failed: may I retry?"));
  return { incident, evidence, ask, flags };
}

const answer = (world: World, ask: string, ...rest: string[]) =>
  world.run(
    "manager",
    "tell",
    "eng:A-1",
    "Retry to see whether upstream recovered",
    "--reply-to",
    ask,
    ...rest,
  );

test("the chief of staff alone answers a staging ask with a retry linked to the ask and incident", async () => {
  const world = fixture(true, [em]);
  try {
    const { incident, evidence, ask, flags } = await incidentWithAsk(world);
    const queued = idFrom(await answer(world, ask, ...flags));
    const message = world.store.getMessage(Number(queued));
    expect(message?.reply_to).toBe(Number(ask));
    expect(message?.text).toContain("Authorized staging retry");
    const event = world.store.eventWhere("staging.retry", { message: Number(queued) }, "newest");
    expect(event?.data).toMatchObject({
      incident: Number(incident),
      evidence: Number(evidence),
      executor: "executor",
    });
  } finally {
    world.store.close();
  }
});

test("the em staging answer keeps the incident, evidence and retry checks of a tl answer", async () => {
  const world = fixture(true, [
    em,
    { session_id: "other-card", name: "eng:A-2", role: "engineer", card_id: "A-2", project: "p" },
    {
      session_id: "other-project",
      name: "eng:A-1-q",
      role: "engineer",
      card_id: card,
      project: "q",
    },
  ]);
  const received = () =>
    world.store.messagesOf(["executor"]).filter((m) => m.from_addr !== "executor").length;
  try {
    const { incident, evidence, ask } = await incidentWithAsk(world);
    // A second incident of the card: a send that names none is ambiguous.
    const other = idFrom(await world.run("verifier", "staging", "failed", card, "attempt.json"));
    expect(await answer(world, ask)).toMatchObject({
      code: 1,
      err: expect.stringContaining("use --incident"),
    });
    // Evidence of the first incident does not belong to the second.
    expect(await answer(world, ask, "--incident", other, "--evidence", evidence)).toMatchObject({
      code: 1,
      err: expect.stringContaining("does not belong"),
    });
    // A retry needs evidence that was cited to the owner, and one short line of reason.
    expect(await answer(world, ask, "--incident", incident)).toMatchObject({ code: 1 });
    expect(
      await world.run(
        "manager",
        "tell",
        "eng:A-1",
        "a\nb",
        "--reply-to",
        ask,
        "--incident",
        incident,
        "--evidence",
        evidence,
      ),
    ).toMatchObject({ code: 1 });
    // An executor of another card, of another project, and the verifier are not the executor.
    const wrong: [string, string][] = [
      ["eng:A-2", "must go from the project's team lead"],
      ["other-project", "requires the card's live executor"],
      ["ver:A-1", "requires the card's live executor"],
    ];
    for (const [to, reason] of wrong)
      expect(
        await world.run(
          "manager",
          "tell",
          to,
          "Retry to see whether upstream recovered",
          "--incident",
          incident,
          "--evidence",
          evidence,
        ),
      ).toMatchObject({ code: 1, err: expect.stringContaining(reason) });
    const retries = world.store.eventsOfKind("staging.retry").length;
    expect(retries).toBe(0);
    expect(world.store.messagesOf(["other-card", "other-project", "verifier"])).toHaveLength(0);
    expect(received()).toBe(0);
    // Named explicitly, the incident is the one selected.
    const queued = idFrom(await answer(world, ask, "--incident", incident, "--evidence", evidence));
    const event = world.store.eventWhere("staging.retry", { message: Number(queued) }, "newest");
    expect(event?.data).toMatchObject({ incident: Number(incident) });
    expect(received()).toBe(1);
  } finally {
    world.store.close();
  }
});

test("the chief of staff is refused with a live tl or without stand-in duty", async () => {
  const cases: { alone: boolean; seats: Seat[] }[] = [
    { alone: true, seats: [em, lead] },
    { alone: false, seats: [em] },
  ];
  for (const { alone, seats } of cases) {
    const world = fixture(alone, seats);
    try {
      const { ask, flags } = await incidentWithAsk(world);
      expect(await answer(world, ask, ...flags)).toMatchObject({
        code: 1,
        err: expect.stringContaining("must go from the project's team lead"),
      });
      expect(
        world.store.messagesOf(["executor"]).filter((m) => m.from_addr !== "executor"),
      ).toHaveLength(0);
    } finally {
      world.store.close();
    }
  }
});

test("the chief of staff is refused for the incident of a project it holds no lead address for", async () => {
  const world = fixture(true, [em]);
  try {
    const { ask } = await incidentWithAsk(world);
    const seq = world.store.newestLanding(card)?.seq;
    const foreign = world.store.appendEvent("staging.failure", {
      card,
      project: "z",
      landing: seq ?? 0,
      attempt: { ...attempt, nextCheck: "inspect hydration inputs" },
    });
    expect(await answer(world, ask, "--incident", String(foreign))).toMatchObject({
      code: 1,
      err: expect.stringContaining("must go from the project's team lead"),
    });
  } finally {
    world.store.close();
  }
});

test("a tl of the project still answers a staging ask", async () => {
  const world = fixture(false, [em, lead]);
  try {
    const { flags } = await incidentWithAsk(world);
    const queued = idFrom(
      await world.run(
        "lead",
        "tell",
        "eng:A-1",
        "Retry to see whether upstream recovered",
        ...flags,
      ),
    );
    expect(world.store.getMessage(Number(queued))?.text).toContain("Authorized staging retry");
  } finally {
    world.store.close();
  }
});
