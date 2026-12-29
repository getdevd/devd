/** A verifier of a post-deploy card runs in a checkout of the installed release; other cards keep the landing commit. */
import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { type SessionSpec, sessionName } from "../../../src/sessions/runner.ts";
import { type SpawnDeps, spawnSession } from "../../../src/sessions/spawn.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CARD = LinearId.parse("C-1");

const LANDED = "a1".repeat(20);
const INSTALLED = "b2".repeat(20);
const NEWER = "c3".repeat(20);
const TAGS: Record<string, string> = { "v1.0.0": INSTALLED, "v2.0.0": NEWER };

/**
 * A git that knows the landing commit, the tag v1.0.0 on INSTALLED (which holds the landing
 * commit) and the tag v2.0.0 on NEWER; `worktree add --detach` records the commit it is given.
 */
function fakeGit(heads: Map<string, string>) {
  const done = (exitCode: number, stdout = "") => ({ exitCode, stdout, stderr: "" });
  const revParse = (arg: string) => {
    const ref = arg.replace("^{commit}", "");
    const found = ref.startsWith("refs/tags/")
      ? TAGS[ref.slice("refs/tags/".length)]
      : [LANDED, INSTALLED, NEWER].find((c) => c === ref);
    return found === undefined ? done(1) : done(0, found);
  };
  return async (_dir: string, args: readonly string[]) => {
    if (args[0] === "remote") return done(0, "git@github.com:acme/devd.git");
    if (args[0] === "rev-parse") return revParse(String(args.at(-1)));
    if (args[0] === "merge-base") return done(args[2] === LANDED ? 0 : 1);
    if (args[0] === "worktree" && args[1] === "add") {
      mkdirSync(String(args[3]), { recursive: true });
      heads.set(String(args[3]), String(args[4]));
    }
    return done(0);
  };
}

/** A repo: a landing commit, tag v1.0.0 on a later commit (installed), tag v2.0.0 on a newer one. */
async function world(kinds: string, version = "1.0.0") {
  const clock = new FakeClock(5_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const dir = tempDir();
  const heads = new Map<string, string>();
  const worktreeGit = fakeGit(heads);
  store.recordMerge({ card_id: CardId.parse("C-1"), repo: dir, merge_time: 1, card_class: "1-3" });
  store.recordLandingEvent(CardId.parse("C-1"), "c", LANDED, null);
  const criteria = kinds
    .split(",")
    .map(
      (k, i) =>
        `C${i + 1} | kind: ${k} | actor: verifier | host: hq | output: /tmp/o${i}.txt | assert: Check.\n   host: hq\n   run: true\n   pass: ok\n`,
    )
    .join("");
  store.saveCardText({
    card_id: CARD,
    connection: "c",
    title: "T",
    description: `## Acceptance criteria\n\n${criteria}`,
    saved_at: 1,
  });
  const runner = new StubRunner();
  const specs: SessionSpec[] = [];
  runner.start = async (spec) => {
    if (spec === undefined) throw new Error("no spec");
    specs.push(spec);
    const sessionId = spec.sessionId ?? crypto.randomUUID();
    return ok({ sessionId, name: sessionName(spec.target), runtime: "claude", handle: sessionId });
  };
  const deps: SpawnDeps & { worktreeGit: typeof worktreeGit } = {
    store,
    runner,
    clock,
    logger: new MemoryLogger(clock),
    lockDir: tempDir(),
    rolesDir: tempDir(),
    worktreeGit,
    releaseRepo: { config: "acme/devd" },
    exec: async () =>
      ok({
        pid: 1,
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: `${version}\nbuilt: x\n`,
        stderr: "",
        truncated: false,
        durationMs: 1,
      }),
  };
  const res = await spawnSession(
    {
      target: { role: "engineer", card: CARD, verifier: true },
      prompt: "go",
      cwd: dir,
      env: {},
      repo: dir,
      project: "p1",
      machine: "hq",
    },
    deps,
  );
  const events = store.eventsOfKind("verifier.checkout");
  return { res, specs, events, heads };
}

describe("the commit of a verifier checkout", () => {
  test("a post-deploy card is checked out at the installed release tag, not a newer one", async () => {
    const w = await world("pre-merge,post-deploy");
    expect(w.res.ok).toBe(true);
    expect(w.heads.get(w.specs[0]?.cwd ?? "")).toBe(INSTALLED);
    expect(INSTALLED).not.toBe(LANDED);
    expect(INSTALLED).not.toBe(NEWER);
    expect(w.events.map((e) => e.data.commit)).toEqual([INSTALLED]);
  });

  test("a card with only pre-merge and post-merge criteria keeps the landing commit", async () => {
    const w = await world("pre-merge,post-merge");
    expect(w.res.ok).toBe(true);
    expect(w.heads.get(w.specs[0]?.cwd ?? "")).toBe(LANDED);
    expect(w.events.map((e) => e.data.commit)).toEqual([LANDED]);
  });

  test("a post-deploy card whose installed release cannot be read does not start", async () => {
    for (const version of ["", "3.0.0"]) {
      const w = await world("post-deploy", version);
      expect(w.res.ok).toBe(false);
      expect(w.specs).toEqual([]);
      expect(w.events).toEqual([]);
    }
  });
});
