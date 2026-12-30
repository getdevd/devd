/**
 * The compiled devd: a landed card of a project with no deploy command waits for a local version
 * page that shows an older commit. Four real `devd tick` passes end with exit 0 and read the page
 * each time. The store holds the wait and its deferral, and no card error, blocker or session.
 */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { exec } from "../../helpers/cli.ts";
import { pinnedHq } from "../../helpers/disk-guard.ts";
import { childEnv } from "../../helpers/env.ts";
import { gateBinary } from "../../helpers/gate-binary.ts";
import { gitIn } from "../../helpers/git-in.ts";
import { realClock } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

const GIT_ENV = {
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};
const TEXT =
  "## Acceptance criteria\n\nC1 | kind: unit | assert: Local.\nC2 | kind: post-deploy | actor: verifier | host: hq | output: /var/proofs/out.txt | assert: Live on HQ.\n   host: hq\n   run: x\n   pass: y\n";

/** True when the newest HQ load reading of the store is above the core count: the gate defers. */
function loadHeld(home: string): boolean {
  const db = new Database(join(home, "devd.db"), { readonly: true });
  try {
    const row = z
      .object({ data: z.string() })
      .nullable()
      .parse(
        db
          .query(
            "SELECT data FROM events WHERE kind = 'machine.load-read' ORDER BY id DESC LIMIT 1",
          )
          .get(),
      );
    if (row === null) return false;
    const read = z.object({ load1: z.number(), cores: z.number() }).parse(JSON.parse(row.data));
    return read.load1 > read.cores;
  } finally {
    db.close();
  }
}

// Whole test: 5 s setup + four 15 s compiled tick limits = 65 s.
test("compiled tick: a wait for a deploy outside devd opens no error, blocker or session", async () => {
  const root = tempDir("outside-deploy-");
  const home = join(root, "devd-home");
  mkdirSync(home, { recursive: true });
  // A real clone of a real origin: the tick fetches origin before it reads the page.
  const remote = join(root, "remote");
  mkdirSync(remote);
  await gitIn(remote, "init", "-q", "-b", "main");
  await gitIn(remote, "commit", "-q", "--allow-empty", "-m", "first");
  const older = (await gitIn(remote, "rev-parse", "HEAD")).trim();
  const repo = join(root, "repo");
  await gitIn(root, "clone", "-q", remote, repo);
  await gitIn(remote, "commit", "-q", "--allow-empty", "-m", "landed");
  const commit = (await gitIn(remote, "rev-parse", "HEAD")).trim();
  expect(commit).not.toBe(older);

  let requests = 0;
  // The server runs in this process: a request that the child sent just before it exited may be
  // handled after the exit is read, so the test waits for the count instead of reading it at once.
  let wake: (() => void) | null = null;
  const server = Bun.serve({
    port: 0,
    fetch: () => {
      requests += 1;
      wake?.();
      return new Response(older);
    },
  });
  try {
    mkdirSync(join(repo, ".devd"), { recursive: true });
    writeFileSync(
      join(repo, ".devd", "config.json"),
      JSON.stringify({
        lint: ["true"],
        test: ["true"],
        test_report: "junit.xml",
        pmv_environment: {
          name: "local",
          base_url: `http://127.0.0.1:${server.port}`,
          version_path: "/version",
        },
      }),
    );
    const tracker = join(home, "tracker.json");
    writeFileSync(
      tracker,
      JSON.stringify({
        id_prefix: "A",
        states: [
          { id: "s-todo", name: "Todo" },
          { id: "s-progress", name: "In Progress" },
          { id: "s-review", name: "In Review" },
          { id: "s-done", name: "Done", type: "completed" },
        ],
        cards: [{ id: "A-1", title: "T", state: "In Review", description: TEXT }],
      }),
    );
    writeFileSync(
      join(home, "config.json"),
      JSON.stringify({
        claude_model: "claude-opus-5-5",
        machines: { hq: pinnedHq(4) },
        connections: {
          c: {
            kind: "file",
            file: tracker,
            states: {
              ready: "Todo",
              in_progress: "In Progress",
              in_review: "In Review",
              done: "Done",
            },
          },
        },
        projects: { p: { repo, connection: "c", teams: ["A"] } },
      }),
    );
    const opened = Store.open(join(home, "devd.db"), realClock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    const card = CardId.parse("A-1");
    store.saveCardText({
      card_id: card,
      connection: "c",
      title: "T",
      description: TEXT,
      saved_at: 1,
    });
    store.recordMerge({ card_id: card, repo, merge_time: realClock.now() - 1, card_class: "1-3" });
    store.appendEvent("card.landed", { card: "A-1", connection: "c", seq: 1, commit, repos: [] });
    store.recordLanding(card, commit);
    // The Engineer of the card ended before the landing.
    const eng = crypto.randomUUID();
    store.insertSession({
      session_id: eng,
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: eng,
      cwd: home,
      status: "running",
      started_at: realClock.now() - 1_000,
    });
    store.recordSessionExit(eng, null);
    store.close();

    const env = childEnv(root, { ...GIT_ENV, DEVD_HOME: home });
    const passes: { exit: number; seen: number; held: boolean }[] = [];
    for (let i = 0; i < 4; i++) {
      const before = requests;
      const tick = await exec({
        cmd: gateBinary(process.env),
        args: ["tick"],
        cwd: home,
        purpose: "test compiled tick outside deploy wait",
        // hygiene-allow real-deadline: a kill limit for a child that exits after one pass; no assertion waits for it.
        timeoutMs: 15_000,
        env,
      });
      // The resource gate runs before the page is read: a host with load above its cores holds the
      // pass, and the tick reads nothing. The gate reads the newest load reading of the store.
      const held = loadHeld(home);
      if (!held) while (requests === before) await new Promise<void>((resolve) => (wake = resolve));
      passes.push({ exit: tick.exitCode ?? -1, seen: requests - before, held });
      console.log(
        `pass ${i + 1} exit ${tick.exitCode} requests ${requests - before} held ${held}\n${tick.stdout}${tick.stderr}`,
      );
    }
    expect(passes.map((p) => p.exit)).toEqual([0, 0, 0, 0]);
    for (const p of passes) if (!p.held) expect(p.seen).toBeGreaterThanOrEqual(1);
    const reads = passes.filter((p) => p.seen > 0).length;

    const db = new Database(join(home, "devd.db"), { readonly: true });
    try {
      const rows = (sql: string) => db.query(sql).all();
      expect(rows("SELECT id FROM events WHERE kind = 'verify.waits'")).toHaveLength(
        reads > 0 ? 1 : 0,
      );
      expect(rows("SELECT id FROM events WHERE kind = 'tick.deferral'")).toHaveLength(reads);
      expect(rows("SELECT id FROM events WHERE kind = 'tick.error'")).toEqual([]);
      expect(rows("SELECT id FROM blockers")).toEqual([]);
      expect(
        rows(
          "SELECT session_id FROM sessions WHERE card_id = 'A-1' AND session_id != '" + eng + "'",
        ),
      ).toEqual([]);
    } finally {
      db.close();
    }
  } finally {
    await server.stop(true);
  }
}, 90_000);
