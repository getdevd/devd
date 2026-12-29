/**
 * One real `devd worker <verb>` process on the worker home argv[2], for the verb argv[3]. The
 * units the worker runs are in `units.json` of that home, so a stop in one process shows in
 * the next. Each call is added to `calls.jsonl` of the home.
 */
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { MachineSession } from "../../../src/sessions/runner.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";

const [wdir, verb] = Bun.argv.slice(2);
if (!wdir || !verb) throw new Error("usage: <worker home> <verb>");
const unitsFile = join(wdir, "units.json");
const units = (): string[] => JSON.parse(readFileSync(unitsFile, "utf8"));

/** A machine whose units are the ids in `units.json`; a stop removes one. */
class UnitsRunner extends FakeSessionRunner {
  constructor() {
    super(async () => ({ code: 0, out: "", err: "" }));
  }
  override async machineSessions() {
    return ok<MachineSession[]>(units().map((sessionId) => ({ sessionId, name: null })));
  }
  override async stop(session: Parameters<FakeSessionRunner["stop"]>[0]) {
    writeFileSync(unitsFile, JSON.stringify(units().filter((id) => id !== session.sessionId)));
    return super.stop(session);
  }
}

const stdin = await Bun.stdin.text();
const runner = new UnitsRunner();
for (const id of units()) runner.statusOf.set(id, ok("running"));
let out = "";
const deps: CliDeps = {
  clock: new FakeClock(1_800_000_000_000),
  env: { HOME: wdir },
  cwd: "/nonexistent",
  out: (t) => {
    out += t;
  },
  err: (t) => process.stderr.write(t),
  which: () => null,
  tracker: () => {
    throw new Error("no tracker");
  },
  reviewer: () => {
    throw new Error("no reviewer");
  },
  verifyResults: storedVerifyResults,
  runner: () => runner,
  git: gitRunner,
  codeHost: () => {
    throw new Error("no code host");
  },
  readStdin: async () => stdin,
};
const code = await main(["worker", verb], deps);
appendFileSync(
  join(wdir, "calls.jsonl"),
  `${JSON.stringify({ verb, stdin, code, out: out.trim() })}\n`,
);
process.stdout.write(out);
process.exit(code);
