import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Logger, LogRecord } from "../../../src/core/log.ts";
import { readChange } from "../../../src/gates/review/change.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";

const DEFECT_SUM = "export function add(a: number, b: number): number {\n  return a - b;\n}\n";
const FIXED_SUM = "export function add(a: number, b: number): number {\n  return a + b;\n}\n";

describe("readChange reads one snapshot", () => {
  test("HEAD moving after the first git call does not change what is read", async () => {
    const repo = await GitRepo.create({
      "src/sum.ts": "export function add(a: number, b: number): number {\n  return 0;\n}\n",
    });
    await repo.git(["checkout", "-q", "-b", "work"]);
    repo.write("src/sum.ts", DEFECT_SUM);
    await repo.commitAll("implement add");
    const seen = await repo.git(["rev-parse", "HEAD"]);
    const seenTree = await repo.git(["rev-parse", "HEAD^{tree}"]);
    repo.write("src/sum.ts", FIXED_SUM);
    repo.write("src/extra.ts", "export const extra = 1;\n");
    await repo.commitAll("fix add");
    const later = await repo.git(["rev-parse", "HEAD"]);
    await repo.git(["reset", "-q", "--hard", seen]);

    // After the first git process exits and before the next starts, the branch moves on.
    const ref = join(repo.dir, ".git", "refs", "heads", "work");
    let moved = false;
    const logger: Logger = {
      log: (record: LogRecord) => {
        if (record.kind === "process" && !moved) {
          writeFileSync(ref, `${later}\n`);
          moved = true;
        }
      },
    };
    const change = await readChange(repo.dir, undefined, { clock: new SupervisedClock(), logger });
    if (!change.ok) throw new Error(change.error.kind);
    expect(moved).toBe(true);
    expect(await repo.git(["rev-parse", "HEAD"])).toBe(later);
    expect({
      headTree: change.value.headTree,
      files: change.value.files,
      diffHasExtra: change.value.diff.includes("extra"),
    }).toEqual({
      headTree: seenTree,
      files: [{ path: "src/sum.ts", text: DEFECT_SUM }],
      diffHasExtra: false,
    });
    expect(change.value.diff).toContain("+  return a - b;");
    expect(change.value.headCommit).toBe(seen);
  });
});
