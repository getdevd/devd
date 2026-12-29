import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { describeConfigError, devdHome, loadConfig } from "../core/config.ts";
import { CardId } from "../core/ids.ts";
import { MemoryLogger } from "../core/log.ts";
import { run } from "../core/run.ts";
import { describeStoreError, Store } from "../core/store.ts";
import { callerOf } from "../messages/address.ts";
import {
  FailedAttempt,
  STAGING_FAILURE,
  STAGING_OBSERVATION,
  STAGING_RETRY,
  StagingIdentifier,
  StagingObservation,
  sameAttempt,
  stagingIncident,
} from "../pmv/staging-failure.ts";
import { VERIFIER_STAGING_SECRET_FILE } from "../sessions/runner.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { describeHqError, hqCallOf } from "./hq-call.ts";
import { storeHooksOf } from "./ledger-of.ts";
import { callerEnv } from "./session-project.ts";

const USAGE = `usage: devd staging failed <card> <attempt.json>
       devd staging observe <card> <incident> <approved-tool> <log-reference>
       devd staging receipt <message>`;

const Failure = z.strictObject({ card: CardId, attempt: FailedAttempt });
type Failure = z.infer<typeof Failure>;
type Observation = { card: string; incident: number; observation: StagingObservation };

function currentVerifier(store: Store, deps: CliDeps, card: string) {
  const caller = callerOf(callerEnv(deps.env), store);
  if (!caller.ok || caller.value.kind !== "session") return null;
  const session = store.getSession(caller.value.from);
  if (!session?.verifier || session.card_id !== card || session.project === null) return null;
  const landing = store.newestLanding(card);
  const started = store.eventWhere("verify.started", { session: session.session_id }, "newest");
  if (landing === null || started?.data.seq !== landing.seq) return null;
  return { session, landing, project: session.project };
}

function refused(deps: CliDeps, reason: string, code = EXIT_FAIL): number {
  deps.err(`devd staging: refused: ${reason}\n`);
  return code;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function withStore(deps: CliDeps, body: (store: Store) => number): number {
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) return refused(deps, describeConfigError(config.error));
  const opened = Store.openIn(home, config.value, deps.clock, storeHooksOf(deps));
  if (!opened.ok) return refused(deps, describeStoreError(opened.error));
  try {
    return body(opened.value);
  } finally {
    opened.value.close();
  }
}

function recordFailure(deps: CliDeps, payload: Failure): number {
  return withStore(deps, (store) =>
    store.atomicallyNow(() => {
      const verifier = currentVerifier(store, deps, payload.card);
      if (verifier === null)
        return refused(deps, "only the card's current verifier may record a failed attempt");
      const id = store.appendEvent(STAGING_FAILURE, {
        card: payload.card,
        project: verifier.project,
        landing: verifier.landing.seq,
        attempt: payload.attempt,
      });
      deps.out(`incident ${id}\n`);
      return EXIT_OK;
    }),
  );
}

function recordObservation(deps: CliDeps, payload: Observation): number {
  return withStore(deps, (store) =>
    store.atomicallyNow(() => {
      const verifier = currentVerifier(store, deps, payload.card);
      const incident = stagingIncident(store, payload.incident);
      if (
        verifier === null ||
        incident?.card !== payload.card ||
        incident.project !== verifier.project
      )
        return refused(deps, "incident is not in the verifier's current landing and project");
      if (!sameAttempt(payload.observation.attempt, incident.attempt))
        return refused(
          deps,
          "log entry is from a different environment, request, step or revision",
        );
      const id = store.appendEvent(STAGING_OBSERVATION, {
        card: payload.card,
        incident: payload.incident,
        session: verifier.session.session_id,
        observation: payload.observation,
      });
      deps.out(`evidence ${id}\n`);
      return EXIT_OK;
    }),
  );
}

async function forward(
  deps: CliDeps,
  args: readonly string[],
  stdin?: string,
): Promise<number | null> {
  const hq = hqCallOf(deps);
  if (hq === null) return null;
  const res = await hq(["staging", ...args], {
    timeoutMs: 30_000,
    ...(stdin === undefined ? {} : { stdin }),
  });
  if (!res.ok) return refused(deps, describeHqError(res.error));
  deps.out(res.value.stdout);
  deps.err(res.value.stderr);
  return res.value.exitCode ?? EXIT_FAIL;
}

function verifierProject(deps: CliDeps, card: string, incidentId: number): string | null {
  let project: string | null = null;
  withStore(deps, (store) => {
    const verifier = currentVerifier(store, deps, card);
    const incident = stagingIncident(store, incidentId);
    if (verifier !== null && incident?.card === card && incident.project === verifier.project)
      project = verifier.project;
    return EXIT_OK;
  });
  return project;
}

async function observe(
  deps: CliDeps,
  card: string,
  incident: number,
  tool: string,
  reference: string,
) {
  if (
    !Number.isSafeInteger(incident) ||
    incident < 1 ||
    !StagingIdentifier.safeParse(reference).success
  )
    return refused(deps, "invalid incident ID or log reference", EXIT_USAGE);
  const remote = await forward(deps, ["observe", card, String(incident), tool, reference]);
  if (remote !== null) return remote;
  const project = verifierProject(deps, card, incident);
  if (project === null)
    return refused(deps, "only the card's current verifier may retrieve evidence");
  const config = loadConfig(join(devdHome(deps.env), "config.json"));
  const settings = config.ok ? config.value.projects?.[project]?.verifier_staging : undefined;
  const path = deps.env.PATH ?? "";
  const executable = settings?.proof_tools.includes(tool) === true ? deps.which(tool, path) : null;
  if (settings?.secret_file === undefined || executable === null)
    return refused(
      deps,
      "the verifier needs a configured staging proof tool and access on headquarters",
    );
  const result = await (deps.exec ?? run)(
    {
      cmd: executable,
      args: ["staging-evidence", reference],
      purpose: "retrieve a staging log observation",
      cwd: deps.cwd,
      timeoutMs: 20_000,
      maxOutputBytes: 8192,
      env: { PATH: path, [VERIFIER_STAGING_SECRET_FILE]: settings.secret_file },
    },
    { clock: deps.clock, logger: new MemoryLogger(deps.clock) },
  );
  if (!result.ok || result.value.exitCode !== 0 || result.value.truncated)
    return refused(deps, "the approved staging proof tool could not retrieve the log entry");
  const observation = StagingObservation.safeParse(parseJson(result.value.stdout));
  if (!observation.success || observation.data.logReference !== reference)
    return refused(deps, "the proof tool did not return the requested log reference");
  return recordObservation(deps, { card, incident, observation: observation.data });
}

function receipt(deps: CliDeps, message: number): number {
  return withStore(deps, (store) => {
    const caller = callerOf(callerEnv(deps.env), store);
    const event = store.eventWhere(STAGING_RETRY, { message }, "newest");
    const id = event?.data.incident;
    const incident = typeof id === "number" ? stagingIncident(store, id) : null;
    if (
      !caller.ok ||
      caller.value.kind !== "session" ||
      event?.data.executor !== caller.value.from ||
      incident === null
    )
      return refused(deps, "no current staging retry receipt for this executor and message");
    deps.out(
      `checked staging retry for ${incident.card}, request ${incident.attempt.request}, step ${incident.attempt.step}\n`,
    );
    return EXIT_OK;
  });
}

async function registerAttempt(deps: CliDeps, first: string, second: string) {
  let attempt: unknown;
  try {
    attempt = parseJson(readFileSync(resolve(deps.cwd, second), "utf8"));
  } catch {
    return refused(deps, "cannot read failed attempt file");
  }
  const parsed = Failure.safeParse({ card: first, attempt });
  if (!parsed.success) return refused(deps, "invalid failed attempt fields", EXIT_USAGE);
  return (
    (await forward(deps, ["failed-stdin"], JSON.stringify(parsed.data))) ??
    recordFailure(deps, parsed.data)
  );
}

export async function stagingCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const [verb, first, second, third, fourth] = args;
  if (verb === "failed" && args.length === 3 && first && second)
    return registerAttempt(deps, first, second);
  if (verb === "observe" && args.length === 5 && first && second && third && fourth)
    return observe(deps, first, Number(second), third, fourth);
  if (verb === "failed-stdin" && args.length === 1) {
    const parsed = Failure.safeParse(parseJson(await deps.readStdin()));
    return parsed.success
      ? recordFailure(deps, parsed.data)
      : refused(deps, "invalid staging evidence fields");
  }
  if (verb === "receipt" && args.length === 2 && first && /^[1-9][0-9]*$/.test(first))
    return (await forward(deps, ["receipt", first])) ?? receipt(deps, Number(first));
  deps.err(`${USAGE}\n`);
  return EXIT_USAGE;
}
