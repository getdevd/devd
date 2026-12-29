/**
 * Seeds an isolated devd home for test/helpers/staging-stand-in/proof.sh: config with the chief of staff
 * alone, a verifier staging proof tool, one landed card and the sessions. With `--dump` it prints
 * the stored messages and staging events instead. STAND_IN_ALONE=0 turns the alone key off and
 * STAND_IN_TL=1 adds a live tech lead session. Usage: bun staging-stand-in-seed.fixture.ts <home> [--dump | --foreign]
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";

const [home, flag] = process.argv.slice(2);
if (home === undefined) throw new Error("usage: <home> [--dump | --foreign]");
const revision = "a".repeat(40);
const devd = join(home, ".devd");
const logs = join(home, "logs");
const open = () => {
  const opened = Store.open(join(devd, "devd.db"), new FakeClock(5_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  return opened.value;
};

if (flag === "--foreign") {
  // An incident of a project that the chief of staff holds no lead address for.
  const store = open();
  const id = store.appendEvent("staging.failure", {
    card: "A-1",
    project: "z",
    landing: store.newestLanding("A-1")?.seq ?? 0,
    attempt: {
      environment: "stage-test",
      request: "carousel-17",
      step: "hydrate",
      revision,
      nextCheck: "inspect",
    },
  });
  console.log(`incident ${id}`);
  store.close();
  process.exit(0);
}

if (flag === "--dump") {
  const store = open();
  for (const m of store.messagesOf(["executor", "em", "manager", "tl:p"]))
    console.log(
      `message ${m.id} ${m.type} ${m.from_addr}->${m.to_addr} reply_to=${m.reply_to}: ${m.text.split("\n")[0]}`,
    );
  for (const kind of [
    "staging.failure",
    "staging.observation",
    "staging.owner-report",
    "staging.retry",
  ])
    for (const e of store.eventsOfKind(kind))
      console.log(`event ${e.id} ${kind} ${JSON.stringify(e.data)}`);
  store.close();
  process.exit(0);
}

mkdirSync(devd, { recursive: true });
mkdirSync(join(home, "bin"));
mkdirSync(join(logs, revision), { recursive: true });
writeFileSync(
  join(logs, "matched-log"),
  `stage-test|hydrate|${revision}|carousel-17|provider_429|provider_429|product\n`,
);
writeFileSync(
  join(logs, revision, "hydrate"),
  '#!/bin/sh\nif [ "$2" = 429 ]; then printf provider_429; fi\n',
  { mode: 0o700 },
);
writeFileSync(
  join(home, "bin", "log-test"),
  `#!/bin/sh
set -eu
dir="$DEVD_VERIFIER_STAGING_SECRET_FILE"
IFS='|' read -r environment step revision request terminal hypothesis payload < "$dir/$2"
detail='{"kind":"supported","cause":"upstream rate limit","transient":true}'
printf '{"attempt":{"environment":"%s","step":"%s","revision":"%s","request":"%s"},"logReference":"%s","outcome":%s}\\n' "$environment" "$step" "$revision" "$request" "$2" "$detail"
`,
  { mode: 0o700 },
);
writeFileSync(
  join(devd, "config.json"),
  JSON.stringify({
    claude_model: "m",
    machines: { hq: { slots: 5 } },
    chief_of_staff: { alone: process.env.STAND_IN_ALONE !== "0" },
    projects: {
      p: { repo: home, verifier_staging: { secret_file: logs, proof_tools: ["log-test"] } },
    },
  }),
);
writeFileSync(
  join(home, "attempt.json"),
  JSON.stringify({
    environment: "stage-test",
    request: "carousel-17",
    step: "hydrate",
    revision,
    nextCheck: "inspect hydration inputs",
  }),
);
const store = open();
store.appendEvent("card.landed", {
  card: "A-1",
  connection: "p",
  seq: 1,
  commit: revision,
  repos: [],
});
store.appendEvent("verify.started", {
  card: "A-1",
  commit: revision,
  seq: 1,
  round: 1,
  session: "verifier",
});
type Seat = Pick<NewSession, "session_id" | "name" | "role" | "card_id" | "project"> & {
  verifier?: true;
};
const seats: Seat[] = [
  {
    session_id: "verifier",
    name: "ver:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    verifier: true,
  },
  { session_id: "executor", name: "eng:A-1", role: "engineer", card_id: "A-1", project: "p" },
  { session_id: "manager", name: "em", role: "em", card_id: null, project: null },
];
if (process.env.STAND_IN_TL === "1")
  seats.push({ session_id: "lead", name: "tl:p", role: "tl", card_id: null, project: "p" });
for (const seat of seats)
  store.insertSession({
    ...seat,
    machine: "hq",
    runtime: "fake",
    handle: seat.session_id,
    cwd: home,
    status: "running",
    started_at: 1,
    secret_hash: hashSessionSecret("proof-secret"),
  });
store.close();
console.log("seeded", home);
