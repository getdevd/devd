/**
 * One harness trial: a run id, a disposable HOME and worktree, and a report file.
 * A retry of the same run id resets the worktree and keeps HOME. The module never
 * resets or writes into $HOME/.devd.
 */
import { existsSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { Verdict } from "./checks.ts";
import {
  assertDisposable,
  type FixtureManifest,
  type PhaseRecord,
  prepare,
  type Run,
  reset,
} from "./fixture.ts";
import type { Provenance } from "./provenance.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface Trial {
  run_id: string;
  home: string;
  work: string;
  fixture: { repo: string; tag: string; sha: string };
  phase1: PhaseRecord | null;
  phase2: PhaseRecord | null;
}

export async function startTrial(
  opts: { manifest: FixtureManifest; root: string; runId?: string },
  run: Run,
): Promise<Trial> {
  const { manifest } = opts;
  const run_id = opts.runId ?? crypto.randomUUID();
  if (!UUID.test(run_id)) throw new Error("bad run id");
  const root = assertDisposable(opts.root);
  const base = join(root, run_id);
  const home = join(base, "home");
  const work = join(base, "work");
  const fixture = { repo: manifest.repo, tag: manifest.tag, sha: manifest.sha };
  if (existsSync(work)) {
    await reset(manifest, work, run);
    return { run_id, home, work, fixture, phase1: null, phase2: null };
  }
  mkdirSync(home, { recursive: true });
  mkdirSync(work, { recursive: true });
  const { phase1, phase2 } = await prepare(manifest, work, run);
  return { run_id, home, work, fixture, phase1, phase2 };
}

function real(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

export interface ReportSteps {
  prompt: {
    exit: number;
    seconds: number;
    timed_out: boolean;
    tokens: { input: number; output: number } | null;
  };
  check: { exit: number; seconds: number };
}

/** Write the report through a temp file in the same directory, then rename it. */
export function writeReport(
  trial: Trial,
  path: string,
  provenance?: Provenance,
  result?: Verdict,
  steps?: ReportSteps,
  sessions?: string[],
): void {
  if (sessions !== undefined && (sessions.length === 0 || sessions.some((id) => id === ""))) {
    throw new Error("refused: sessions must be a non-empty list of non-empty ids");
  }
  const parent = real(dirname(resolve(path)));
  const devd = real(join(process.env.HOME ?? homedir(), ".devd"));
  if (parent === devd || parent.startsWith(devd + sep)) {
    throw new Error("refused: report path is inside $HOME/.devd");
  }
  const { run_id, fixture, home, work, phase1, phase2 } = trial;
  const body = JSON.stringify(
    {
      run_id,
      fixture,
      home,
      work,
      phase1,
      phase2,
      ...(provenance ? { provenance } : {}),
      ...(result ? { result } : {}),
      ...(steps ? { prompt: steps.prompt, check: steps.check } : {}),
      ...(sessions ? { sessions } : {}),
    },
    null,
    2,
  );
  const tmp = join(parent, `.${basename(path)}.${crypto.randomUUID()}.tmp`);
  try {
    writeFileSync(tmp, `${body}\n`);
    renameSync(tmp, join(parent, basename(path)));
  } finally {
    rmSync(tmp, { force: true });
  }
}
