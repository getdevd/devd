/** The tick moves ended decisions to the archive and sends the EM a daily review. */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { lockDecisions } from "../../../src/core/decisions.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { REVIEW_PREFIX, reviewDecisions } from "../../../src/tick/decisions.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const START = Date.parse("2026-11-20T09:00:00Z");

const session = (
  name: string,
  role: "em" | "tl",
  project: string | null,
): Parameters<Store["insertSession"]>[0] => ({
  session_id: `id-${name}`,
  name,
  role,
  card_id: null,
  project,
  machine: "local",
  runtime: "claude",
  handle: "h",
  cwd: "/x",
  status: "running",
  started_at: START,
});

function tickWorld() {
  const home = tempDir();
  const dir = join(home, ".devd");
  mkdirSync(dir);
  const config: Config = { claude_model: "m", machines: {}, projects: {} };
  writeFileSync(join(dir, "config.json"), JSON.stringify(config));
  const clock = new FakeClock(START);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.insertSession(session("em", "em", null));
  opened.value.insertSession(session("tl:p1", "tl", "p1"));
  opened.value.close();
  const deps: CliDeps = {
    clock,
    env: { HOME: home },
    cwd: "/nonexistent",
    out: () => {},
    err: () => {},
    which: (c) => (c === "claude" ? "/bin/claude" : null),
    probe: fakeProbe(),
    tracker: () => {
      throw new Error("no tracker");
    },
    reviewer: () => {
      throw new Error("never");
    },
    verifyResults: storedVerifyResults,
    runner: () => new StubRunner(),
    git: gitRunner,
    codeHost: () => {
      throw new Error("never");
    },
    readStdin: async () => "",
  };
  const messages = (): string[] => {
    const s = Store.open(join(dir, "devd.db"), clock);
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return s.value
        .messagesOf(["devd"])
        .filter((m) => m.from_addr === "devd" && m.text.startsWith("decision "))
        .map((m) => `${m.to_addr} ${m.text}`);
    } finally {
      s.value.close();
    }
  };
  /** The pass-level phases of the tick log, in order, from line `from` on. */
  const phases = (from: number): string[] =>
    readFileSync(join(dir, "devd.log"), "utf8")
      .split("\n")
      .slice(from)
      .filter((l) => l.includes('"tick_phase"'))
      .map((l) => JSON.parse(l))
      .filter((l: { project?: string }) => l.project === undefined)
      .map((l: { phase: string }) => l.phase);
  const logLines = () =>
    existsSync(join(dir, "devd.log"))
      ? readFileSync(join(dir, "devd.log"), "utf8").split("\n").length - 1
      : 0;
  /** The data of the newest tick.error event as JSON, or null. */
  const tickError = (): string | null => {
    const s = Store.open(join(dir, "devd.db"), clock);
    if (!s.ok) throw new Error(s.error.kind);
    try {
      const row = s.value.newestEventOfKind("tick.error");
      return row === null ? null : JSON.stringify(row.data);
    } finally {
      s.value.close();
    }
  };
  return { home, dir, clock, deps, messages, phases, logLines, tickError };
}

describe("a tick pass expires decisions", () => {
  test("archives the ended decision first in the pass, keeps the future one, then ends it later", async () => {
    const w = tickWorld();
    const path = join(w.dir, "decisions.md");
    const archive = join(w.dir, "decisions-archive.md");
    const ended =
      "- Compact at 120000, test for 24 h. (decision d-11111111, added 2026-11-19, until 2026-11-20T08:00:00Z)";
    const future =
      "- Hold MOX-1. (decision d-22222222, added 2026-11-20, until 2026-11-20T12:00:00Z)";
    const keep = "- Cap is 3. (decision d-33333333, added 2026-11-20)";
    writeFileSync(path, `${ended}\n${future}\n${keep}\n`);

    await main(["tick"], w.deps);
    expect(readFileSync(path, "utf8")).toBe(`${future}\n${keep}\n`);
    expect(readFileSync(archive, "utf8")).toBe(`${ended} removed 2026-11-20T09:00:00Z (expired)\n`);
    expect(w.messages()).toEqual([
      "em decision removed d-11111111 (expired): Compact at 120000, test for 24 h.",
      "tl:p1 decision removed d-11111111 (expired): Compact at 120000, test for 24 h.",
    ]);
    // The expiry is the first rule of the pass.
    expect(w.phases(0)[0]).toBe("expireDecisions");

    // A pass before the second decision's until keeps it.
    w.clock.advance(2 * HOUR);
    await main(["tick"], w.deps);
    expect(readFileSync(path, "utf8")).toBe(`${future}\n${keep}\n`);

    // The next pass after it archives it.
    w.clock.advance(HOUR + 1000);
    const from = w.logLines();
    await main(["tick"], w.deps);
    expect(readFileSync(path, "utf8")).toBe(`${keep}\n`);
    expect(readFileSync(archive, "utf8")).toBe(
      `${ended} removed 2026-11-20T09:00:00Z (expired)\n` +
        `${future} removed 2026-11-20T12:00:01Z (expired)\n`,
    );
    expect(w.messages().slice(2)).toEqual([
      "em decision removed d-22222222 (expired): Hold MOX-1.",
      "tl:p1 decision removed d-22222222 (expired): Hold MOX-1.",
    ]);
    expect(w.phases(from)[0]).toBe("expireDecisions");
  });
});

describe("an expiry that cannot finish is recorded, the other steps run, and the next pass retries", () => {
  const ENDED =
    "- Compact at 120000. (decision d-11111111, added 2026-11-19, until 2026-11-20T08:00:00Z)";
  const KEEP = "- Cap is 3. (decision d-33333333, added 2026-11-20)";

  test("a failed archive write leaves decisions.md unchanged and sends nothing", async () => {
    const w = tickWorld();
    const path = join(w.dir, "decisions.md");
    const archive = join(w.dir, "decisions-archive.md");
    writeFileSync(path, `${ENDED}\n${KEEP}\n`);
    mkdirSync(archive); // An append to a directory fails.

    await main(["tick"], w.deps);
    expect(readFileSync(path, "utf8")).toBe(`${ENDED}\n${KEEP}\n`);
    expect(w.messages()).toEqual([]);
    expect(w.tickError()).toContain("cannot write the archive");
    // The failed step holds back no other step of the pass.
    expect(w.phases(0)).toContain("deliverPending");

    rmSync(archive, { recursive: true });
    w.clock.advance(60_000);
    await main(["tick"], w.deps);
    expect(readFileSync(path, "utf8")).toBe(`${KEEP}\n`);
    expect(readFileSync(archive, "utf8")).toBe(`${ENDED} removed 2026-11-20T09:01:00Z (expired)\n`);
    expect(w.messages()).toHaveLength(2);
  });

  test("a lock held past the 5 s wait fails the step; after release the next pass expires", async () => {
    const w = tickWorld();
    const path = join(w.dir, "decisions.md");
    writeFileSync(path, `${ENDED}\n${KEEP}\n`);
    const held = await lockDecisions(path, w.clock, 0);
    if (!held.ok) throw new Error(held.error);

    const before = w.clock.now();
    await main(["tick"], w.deps);
    expect(w.clock.now() - before).toBeGreaterThanOrEqual(5_000);
    expect(readFileSync(path, "utf8")).toBe(`${ENDED}\n${KEEP}\n`);
    expect(w.tickError()).toContain("decisions.md is locked");
    expect(w.phases(0)).toContain("deliverPending");

    held.value.release();
    w.clock.advance(60_000);
    await main(["tick"], w.deps);
    expect(readFileSync(path, "utf8")).toBe(`${KEEP}\n`);
    expect(w.messages()).toHaveLength(2);
  });
});

describe("the daily decisions review", () => {
  function world(text: string | null) {
    const home = tempDir();
    const clock = new FakeClock(START);
    const opened = Store.open(join(home, "devd.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    if (text !== null) writeFileSync(join(home, "decisions.md"), text);
    const reviews = () =>
      opened.value
        .messagesOf(["em"])
        .filter((m) => m.from_addr === "devd" && m.text.startsWith(REVIEW_PREFIX));
    return { home, clock, store: opened.value, reviews };
  }

  const old = (id: string, added: string, text: string) =>
    `- ${text} (decision ${id}, added ${added})`;

  test("lists the three old untimed decisions oldest first and the untagged line", () => {
    const w = world(
      [
        "# Owner decisions",
        "",
        old("d-bbbbbbbb", "2026-10-20", "Second oldest."),
        "- Hand written rule.",
        old("d-aaaaaaaa", "2026-10-01", "Oldest."),
        old("d-cccccccc", "2026-11-01", "Third."),
        old("d-dddddddd", "2026-11-15", "New one."),
        "- Timed. (decision d-eeeeeeee, added 2026-10-01, until 2026-12-01T00:00:00Z)",
        "",
      ].join("\n"),
    );
    const id = reviewDecisions(w.store, w.home, w.clock.now());
    expect(id).not.toBeNull();
    const [review, ...more] = w.reviews();
    expect(more).toEqual([]);
    expect(review?.to_addr).toBe("em");
    const lines = review?.text.split("\n") ?? [];
    expect(
      lines[0]?.startsWith("decisions review: 6 decisions; the session-start print has "),
    ).toBe(true);
    expect(lines[0]).toContain("of the 9000 limit (fits)");
    expect(lines.slice(2)).toEqual([
      "d-aaaaaaaa (added 2026-10-01): Oldest.",
      "d-bbbbbbbb (added 2026-10-20): Second oldest.",
      "d-cccccccc (added 2026-11-01): Third.",
      "untagged line 4",
      "Ask the owner once with `devd ask owner`, listing these ids, which to remove. Then run `devd decision remove <id>` only for ids the owner names.",
    ]);
  });

  test("no candidate and a print that fits: no review message", () => {
    const w = world(`${old("d-dddddddd", "2026-11-15", "New one.")}\n`);
    expect(reviewDecisions(w.store, w.home, w.clock.now())).toBeNull();
    expect(w.reviews()).toEqual([]);
  });

  test("a print that does not fit is reviewed even with no old decision", () => {
    const long = Array.from({ length: 40 }, (_, i) =>
      old(`d-${String(i).padStart(8, "0")}`, "2026-11-19", "x".repeat(250)),
    ).join("\n");
    const w = world(`${long}\n`);
    expect(reviewDecisions(w.store, w.home, w.clock.now())).not.toBeNull();
    expect(w.reviews()[0]?.text.split("\n")[0]).toContain("(does not fit)");
  });

  test("a second run inside 24 h sends nothing; a run after 24 h runs again", () => {
    const w = world(`${old("d-aaaaaaaa", "2026-10-01", "Oldest.")}\n`);
    expect(reviewDecisions(w.store, w.home, w.clock.now())).not.toBeNull();
    w.clock.advance(DAY - 1);
    expect(reviewDecisions(w.store, w.home, w.clock.now())).toBeNull();
    expect(w.reviews()).toHaveLength(1);
    w.clock.advance(1);
    expect(reviewDecisions(w.store, w.home, w.clock.now())).not.toBeNull();
    expect(w.reviews()).toHaveLength(2);
  });

  test("a run with nothing to review still counts as the day's run", () => {
    const w = world(null);
    expect(reviewDecisions(w.store, w.home, w.clock.now())).toBeNull();
    writeFileSync(join(w.home, "decisions.md"), `${old("d-aaaaaaaa", "2026-10-01", "Oldest.")}\n`);
    w.clock.advance(DAY - 1);
    expect(reviewDecisions(w.store, w.home, w.clock.now())).toBeNull();
    w.clock.advance(1);
    expect(reviewDecisions(w.store, w.home, w.clock.now())).not.toBeNull();
  });
});
