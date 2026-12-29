import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CardId } from "../../../src/core/ids.ts";
import { acquireLock } from "../../../src/core/locks.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { Store } from "../../../src/core/store.ts";
import { gateKey } from "../../../src/verify/timed-gate.ts";
import { verifyCard } from "../../../src/verify/verify.ts";
import { SandboxRepo } from "../../helpers/sandbox-repo.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir, withoutLiveOutputLine } from "../../helpers/tmp.ts";

const SLOW = 40 * 60_000;
const CARD = "MOX-1";
const NO_BEHAVIOUR = { no_behaviour: "a refactor" };

async function setup(notice: (line: string) => void = () => {}) {
  const repo = await SandboxRepo.create();
  const lockDir = tempDir();
  const clock = new SupervisedClock(5_000);
  const opened = Store.open(join(repo.home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const run = () =>
    verifyCard(
      { card: CardId.parse(CARD), checkPath: repo.check(NO_BEHAVIOUR), cwd: repo.dir },
      {
        clock,
        logger: new MemoryLogger(clock),
        env: repo.env(),
        store,
        lockDir,
        notice: (line) => void (withoutLiveOutputLine(line) !== "" && notice(line)),
      },
    );
  return {
    repo,
    lockDir,
    clock,
    store,
    run,
    marker: join(lockDir, "verify-running", `${CARD}.json`),
  };
}

describe("verifyCard marker", () => {
  test(
    "present while lint runs with this pid and the clock; gone after a pass",
    async () => {
      const t = await setup();
      const listing = join(t.repo.scratch, "listing");
      const body = join(t.repo.scratch, "body");
      t.repo.config({
        lint: [
          "sh",
          "-c",
          `ls '${join(t.lockDir, "verify-running")}' > '${listing}'; cat '${t.marker}' > '${body}'`,
        ],
      });
      const out = await t.run();
      expect(out.error).toBeNull();
      expect(readFileSync(listing, "utf8").trim().split("\n")).toEqual([`${CARD}.json`]);
      expect(JSON.parse(readFileSync(body, "utf8"))).toEqual({
        pid: process.pid,
        started_at: 5_000,
      });
      expect(existsSync(t.marker)).toBe(false);
    },
    SLOW,
  );

  test(
    "gone after a failing lint and after a dirty tree",
    async () => {
      const t = await setup();
      t.repo.config({ lint: ["sh", "-c", "exit 1"] });
      expect((await t.run()).error).not.toBeNull();
      expect(existsSync(t.marker)).toBe(false);
      t.repo.config({});
      t.repo.write("src/math.ts", "changed\n");
      expect((await t.run()).error?.kind).toBe("dirty-tree");
      expect(existsSync(t.marker)).toBe(false);
    },
    SLOW,
  );

  test(
    "present while the call waits for the gate; gone after it returns",
    async () => {
      const seen: boolean[] = [];
      let release = () => {};
      const t = await setup(() => {
        seen.push(existsSync(t.marker));
        release();
      });
      mkdirSync(t.lockDir, { recursive: true });
      const gate = await acquireLock(
        join(t.lockDir, `verify-gate-${gateKey("", join(t.repo.dir, ".git"))}.lock`),
        { timeoutMs: 0 },
        { clock: t.clock, label: "MOX-9" },
      );
      if (!gate.ok) throw new Error("could not hold the gate");
      release = () => gate.value.release();
      const out = await t.run();
      expect(seen).toEqual([true]);
      expect(out.error).toBeNull();
      expect(existsSync(t.marker)).toBe(false);
    },
    SLOW,
  );

  test(
    "marker I/O failures do not change the outcome",
    async () => {
      const normal = await setup();
      const base = await normal.run();
      expect(base.error).toBeNull();

      const w = await setup();
      writeFileSync(join(w.lockDir, "verify-running"), "not a directory");
      const wrote = await w.run();
      expect(wrote.error).toBeNull();
      expect(wrote.result?.passed).toBe(true);
      const stored = w.store.getVerification(
        CardId.parse(CARD),
        wrote.result?.base_commit ?? "",
        wrote.result?.tree_id ?? "",
        "static",
      );
      expect(stored?.card_id).toBe(CardId.parse(CARD));
      expect(stored?.passed).toBe(true);
      expect(stored?.verified_at).toBe(5_000);

      const r = await setup();
      r.repo.config({
        lint: ["sh", "-c", `rm -f '${r.marker}'; mkdir '${r.marker}'; touch '${r.marker}/x'`],
      });
      const removed = await r.run();
      expect(removed.error).toBeNull();
      expect(removed.result?.passed).toBe(true);
      expect(
        r.store.getVerification(
          CardId.parse(CARD),
          removed.result?.base_commit ?? "",
          removed.result?.tree_id ?? "",
          "static",
        ),
      ).not.toBeNull();
      expect(readdirSync(join(r.lockDir, "verify-running"))).toEqual([`${CARD}.json`]);
    },
    SLOW,
  );
});
