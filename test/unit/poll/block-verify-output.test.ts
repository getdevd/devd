/**
 * The verify output fact of a block: the newest saved output of the card that is not newer than
 * the ask, read from the worker; missing, with its own reason, in each other case.
 */
import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { collectBlockInput } from "../../../src/poll/block-input.ts";
import type { Transport } from "../../../src/remote/transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Loaded at run time so that a tree without the function fails by an assertion, not an import error.
const branchMod = await import("../../../src/poll/block-branch.ts");
const readWorkerVerifyOutput: typeof import("../../../src/poll/block-branch.ts").readWorkerVerifyOutput =
  (...a) => {
    expect(typeof branchMod.readWorkerVerifyOutput).toBe("function");
    return branchMod.readWorkerVerifyOutput(...a);
  };

const T0 = Date.UTC(2026, 11, 20, 12);
const ENG = "11111111-1111-4111-8111-111111111111";
const CARD = "mox-1";

function world(passed: boolean | null) {
  const root = tempDir();
  const home = join(root, ".devd");
  mkdirSync(home);
  const clock = new FakeClock(T0);
  const logger = new MemoryLogger(clock);
  const opened = Store.open(join(home, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession({
    session_id: ENG,
    name: "eng",
    role: "engineer",
    card_id: CARD,
    project: "proj",
    machine: "w1",
    runtime: "claude",
    handle: ENG,
    cwd: root,
    status: "running",
    started_at: T0 - 1,
    launch_model: "opus",
  });
  if (passed !== null)
    store.putVerification(
      {
        card_id: CardId.parse(CARD),
        base_commit: "a".repeat(40),
        tree_id: "b".repeat(40),
        passed,
        verified_at: T0 - 5000,
        result: { head_commit: "c".repeat(40) },
      },
      "static",
    );
  const id = store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: ENG,
    to: "tl:proj",
    text: "stuck",
    card_id: CARD,
  });
  const ask = store.getMessage(id);
  if (ask === null) throw new Error("no ask");
  // A unit test starts no process: this stand-in answers the two calls of the reader in process,
  // from the same folders that the reader lists (the shell script itself runs in the real run).
  const field = (marker: string, key: string): string =>
    new RegExp(`^${key}=(.*)$`, "m").exec(marker)?.[1] ?? "";
  const same: Transport = {
    exec: async (_m, argv) => {
      const base = join(home, "tmp", "push-output", CARD);
      const done = (stdout: string) =>
        ok({
          pid: 0,
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdout,
          stderr: "",
          truncated: false,
          durationMs: 0,
        });
      if (argv[0] === "cat") return done(readFileSync(argv[1] ?? "", "utf8"));
      const rows: string[] = [];
      for (const name of existsSync(base) ? readdirSync(base).sort() : []) {
        const file = join(base, name, "output.txt");
        const marker = readFileSync(join(base, name, ".devd-temp"), "utf8");
        const written = (statSync(file).mtimeMs / 1000).toFixed(3);
        rows.push(`${field(marker, "created")} ${field(marker, "created_ms")} ${written} ${file}`);
      }
      return done(`${rows.join("\n")}\n`);
    },
  };
  const save = (name: string, createdMs: number, text: string): void => {
    const dir = join(home, "tmp", "push-output", CARD, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, ".devd-temp"),
      `owner=${CARD}\ncreated=${Math.floor(createdMs / 1000)}\ncreated_ms=${createdMs}\n`,
    );
    writeFileSync(join(dir, "output.txt"), text);
    utimesSync(join(dir, "output.txt"), createdMs / 1000, createdMs / 1000);
  };
  const facts = async (transport: Transport) => {
    const out = await readWorkerVerifyOutput(
      { transport, clock },
      { machine: "w1", card: CARD, at: ask.created_at },
    );
    const input = await collectBlockInput(
      { store, projects: {}, decisions: null, run: { clock, logger } },
      ask,
      undefined,
      out,
    );
    if ("skip" in input) throw new Error(input.skip);
    return input.items.find((i) => i.file === "verify-output.txt");
  };
  return { same, save, facts, ask };
}

/** A transport whose listing drops the fields named by `drop` (1: created_ms, 2: file time). */
function without(t: Transport, ...drop: number[]): Transport {
  return {
    exec: async (m, argv, opts) => {
      const res = await t.exec(m, argv, opts);
      if (!res.ok || argv[0] !== "sh") return res;
      const stdout = res.value.stdout.replace(
        /^(\d+) (\d*) ([\d.]*) /gm,
        (_all, c, ms, w) => `${c} ${drop.includes(1) ? "" : ms} ${drop.includes(2) ? "" : w} `,
      );
      return ok({ ...res.value, stdout });
    },
  };
}
const seconds = (t: Transport): Transport => without(t, 1, 2);
const legacy = (t: Transport): Transport => without(t, 1);

describe("verify output fact", () => {
  test("a verify that starts after the ask in the same second is not used", async () => {
    const w = world(false);
    w.save("t-1", w.ask.created_at - 10_000, "BEFORE THE ASK");
    w.save("t-2", w.ask.created_at + 300, "AFTER THE ASK, SAME SECOND");
    expect((await w.facts(w.same))?.text).toBe("BEFORE THE ASK");
  });

  test("an older marker is ordered by the write time of the file", async () => {
    // A pass followed by a failure in the same second: the failure output is kept.
    const w = world(true);
    w.save("t-1", w.ask.created_at - 4_500, "FAILURE AFTER THE PASS");
    expect((await w.facts(legacy(w.same)))?.text).toBe("FAILURE AFTER THE PASS");
    // A failure followed by a pass in the same second: the output is hidden.
    const b = world(true);
    b.save("t-1", b.ask.created_at - 5_200, "FAILURE BEFORE THE PASS");
    expect((await b.facts(legacy(b.same)))?.status).toBe("missing");
  });

  test("without a fractional file time, an output in the second of a pass is missing with its own reason", async () => {
    // The pass row is 5 s before the ask; the output starts in that same second.
    const w = world(true);
    w.save("t-1", w.ask.created_at - 4_500, "SAME SECOND OUTPUT");
    const f = await w.facts(seconds(w.same));
    expect(f?.status).toBe("missing");
    expect(f?.text).toContain("known to the second only");
    expect(f?.text).not.toContain("SAME SECOND OUTPUT");
    // An output from a whole second before the pass is still hidden by it.
    const old = world(true);
    old.save("t-1", old.ask.created_at - 10_000, "OLD");
    expect((await old.facts(seconds(old.same)))?.status).toBe("missing");
  });

  test("the newest output not newer than the ask is used", async () => {
    const w = world(false);
    w.save("t-1", w.ask.created_at - 20_000, "OLD OUTPUT");
    w.save("t-2", w.ask.created_at - 10_000, "NEW OUTPUT");
    w.save("t-3", w.ask.created_at + 60_000, "LATER OUTPUT");
    const f = await w.facts(w.same);
    expect(f?.status).toBe("ok");
    expect(f?.text).toBe("NEW OUTPUT");
  });

  test("a failed verify that stored no row still gives its output, and a newer pass hides an older one", async () => {
    const none = world(null);
    none.save("t-1", none.ask.created_at - 10_000, "FAILED OUTPUT");
    expect((await none.facts(none.same))?.text).toBe("FAILED OUTPUT");
    // The row of the pass is 5 s before the ask: an output from 10 s before it is older.
    const older = world(true);
    older.save("t-1", older.ask.created_at - 10_000, "OLD");
    expect((await older.facts(older.same))?.status).toBe("missing");
    // An output saved after the pass is newer than it: the last verify failed.
    const newer = world(true);
    newer.save("t-1", newer.ask.created_at - 2_000, "NEWER FAILURE");
    expect((await newer.facts(newer.same))?.text).toBe("NEWER FAILURE");
    // A failure followed by a pass in the same second: the output is older than the pass row.
    const passAfter = world(true);
    passAfter.save("t-1", passAfter.ask.created_at - 5_200, "FAILED BEFORE THE PASS");
    expect((await passAfter.facts(passAfter.same))?.status).toBe("missing");
    // A failure that starts in the same second as the pass (the pass row is 5 s before the ask).
    const same = world(true);
    same.save("t-1", same.ask.created_at - 4_500, "SAME SECOND FAILURE");
    expect((await same.facts(same.same))?.text).toBe("SAME SECOND FAILURE");
  });

  test("a passed last verify, no file and a silent machine are each missing with a reason", async () => {
    const passed = world(true);
    passed.save("t-1", passed.ask.created_at - 10_000, "OUT");
    const p = await passed.facts(passed.same);
    expect(p?.status).toBe("missing");
    expect(p?.text).toContain("passed");

    const none = await world(false).facts(world(false).same);
    expect(none?.status).toBe("missing");
    expect(none?.text).toContain("no saved verify output");

    const w = world(false);
    w.save("t-1", w.ask.created_at - 10_000, "OUT");
    const silent: Transport = { exec: async () => err({ kind: "unreachable", detail: "down" }) };
    const s = await w.facts(silent);
    expect(s?.status).toBe("missing");
    expect(s?.text).toContain("down");
  });

  test("a long output keeps its first 10000 and last 50000 characters", async () => {
    const w = world(false);
    const text = `${"H".repeat(10_000)}${"m".repeat(140_000)}${"T".repeat(50_000)}`;
    w.save("t-1", w.ask.created_at - 10_000, text);
    const f = await w.facts(w.same);
    expect(f?.status).toBe("ok");
    expect(f?.text.startsWith("H".repeat(10_000))).toBe(true);
    expect(f?.text.endsWith("T".repeat(50_000))).toBe(true);
    expect(f?.text).toContain("[cut: 140000 characters in the middle]");
    expect(f?.text.length).toBeLessThan(60_200);
  });

  test("a secret in the output does not reach the fact", async () => {
    const w = world(false);
    w.save(
      "t-1",
      w.ask.created_at - 10_000,
      "error\nAPI_KEY=sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEF\n",
    );
    const f = await w.facts(w.same);
    expect(f?.status).toBe("missing");
    expect(f?.text).not.toContain("sk-ant");
  });
});
