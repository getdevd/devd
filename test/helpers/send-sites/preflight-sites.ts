/** The send sites of the pre-launch check: a check that passes, one that cannot run, one that died, a kit. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { type PreflightSeams, preflightAdmits } from "../../../src/tick/preflight.ts";
import { childEnv } from "../env.ts";
import { tempDir } from "../tmp.ts";
import type { Ran, Row, Site } from "./kit.ts";
import { NOW } from "./kit.ts";
import { storeTell } from "./tick-kit.ts";

const card = (...runs: string[]): string =>
  `## Acceptance criteria\n\n${runs
    .map((r, i) => `C${i + 1} | kind: pre-merge | run: \`${r}\` | assert: check ${i + 1}\n`)
    .join("\n")}`;

const row = (kind: string): Row[] => [{ kind, to: "tl:p", state: "pending" }];

/** A real store, recording launch seams, and the kit files of a temporary home. */
function rig() {
  const home = tempDir();
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(home, "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const seams: PreflightSeams = {
    launch: () => true,
    active: () => false,
    reach: async () => true,
  };
  const env: Record<string, string> = childEnv(home, {});
  const ctx = {
    env,
    store,
    life: { clock },
    preflightSeams: seams,
    tell: storeTell(store),
    failed: false,
    tally: {
      rows: 0,
      acted: 0,
      flags: 0,
      notices: 0,
      errors: 0,
      errorEvents: 0,
      unreachable: [],
      flagKeys: [],
    },
  };
  const repo = tempDir();
  const admits = (id: string, text: string, kit: string | null = null) =>
    preflightAdmits(ctx, "p", repo, id, text, 1, 0, 0, { kit });
  /** Plays the end of the run of the card: the exit code and stderr of its one command. */
  const finish = (id: string, code: number, stderr: string) => {
    const started = store.eventsOfKind("preflight.started").findLast((e) => e.data.card === id);
    const dir = String(started?.data.dir);
    writeFileSync(join(dir, "1-0.code"), `${code}\n`);
    writeFileSync(join(dir, "1-0.err"), stderr);
    writeFileSync(join(dir, "done"), "");
  };
  const writeKit = (name: string, resources: unknown[]) => {
    mkdirSync(join(home, ".devd", "kits"), { recursive: true });
    writeFileSync(
      join(home, ".devd", "kits", `${name}.json`),
      JSON.stringify({ environment: name, resources }),
    );
  };
  return { store, admits, finish, writeKit };
}

export const PREFLIGHT_SITES: Site[] = [
  {
    id: "tick/preflight.ts:recordDied:preflight-died",
    rows: row("preflight-died"),
    run: async (): Promise<Ran> => {
      const r = rig();
      const text = card("test -f ./nope", "true");
      const after = r.store.maxMessageId();
      for (let i = 0; i < 10; i++) await r.admits("MOX-1", text);
      return { store: r.store, after };
    },
  },
];
