import { describe, expect, test } from "bun:test";
import { readChange } from "../../../src/gates/review/change.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";

const deps = () => ({ clock: new SupervisedClock(), logger: { log: () => {} } });
const MIB = 1024 * 1024;
/** `lines` lines of about 50 bytes each. */
const body = (tag: string, lines: number) =>
  `${Array.from({ length: lines }, (_, i) => `${tag} line ${i} ${"x".repeat(30)}`).join("\n")}\n`;

async function repoWith(files: Record<string, string>) {
  const repo = await GitRepo.create({ "keep.txt": "kept\n", ...files });
  await repo.git(["checkout", "-q", "-b", "work"]);
  return repo;
}

describe("review size limit counts the added side", () => {
  test("whole deleted files become one line each, added text stays", async () => {
    const big = body("a", 21_000);
    const repo = await repoWith({ "old/a.txt": big, "old/b.txt": big });
    await repo.git(["rm", "-q", "-r", "old"]);
    repo.write("new.txt", body("n", 2000));
    await repo.commitAll("drop old");
    const res = await readChange(repo.dir, undefined, deps());
    expect(res.ok ? "ok" : res.error.kind).toBe("ok");
    if (!res.ok) return;
    const { diff, paths } = res.value;
    expect(diff).toContain("deleted file old/a.txt (21000 lines)\n");
    expect(diff).toContain("deleted file old/b.txt (21000 lines)\n");
    expect(diff).not.toContain("a line 5 ");
    expect(diff).toContain("+n line 5 ");
    expect(paths).toEqual(["new.txt"]);
  });

  test("a change that only deletes whole files passes", async () => {
    const repo = await repoWith({ "x.txt": body("x", 21_000), "y.txt": body("y", 21_000) });
    await repo.git(["rm", "-q", "x.txt", "y.txt"]);
    await repo.commitAll("drop both");
    const res = await readChange(repo.dir, undefined, deps());
    expect(res.ok ? "ok" : res.error.kind).toBe("ok");
    if (!res.ok) return;
    expect(res.value.diff).toBe(
      "deleted file x.txt (21000 lines)\ndeleted file y.txt (21000 lines)\n",
    );
  });

  test("an empty deleted file is one line with zero lines", async () => {
    const repo = await repoWith({ "empty.txt": "" });
    await repo.git(["rm", "-q", "empty.txt"]);
    await repo.commitAll("drop empty");
    const res = await readChange(repo.dir, undefined, deps());
    expect(res.ok ? "ok" : res.error.kind).toBe("ok");
    if (!res.ok) return;
    expect(res.value.diff).toBe("deleted file empty.txt (0 lines)\n");
  });

  test("a kept file with 1.2 MiB of changes is refused", async () => {
    const repo = await repoWith({ "k.txt": body("o", 25_000) });
    repo.write("k.txt", body("p", 25_000));
    await repo.commitAll("rewrite");
    const res = await readChange(repo.dir, undefined, deps());
    expect(res.ok ? "ok" : res.error.kind).toBe("too-large");
  });

  test("1.2 MiB of new files is refused", async () => {
    const repo = await repoWith({});
    repo.write("n.txt", `${"y".repeat(MIB + 200_000)}\n`);
    await repo.commitAll("add");
    const res = await readChange(repo.dir, undefined, deps());
    expect(res.ok ? "ok" : res.error.kind).toBe("too-large");
  });

  test("a kept file keeps its deleted lines", async () => {
    const repo = await repoWith({ "k.txt": "one\ntwo\nthree\n" });
    repo.write("k.txt", "one\nthree\n");
    await repo.commitAll("trim");
    const res = await readChange(repo.dir, undefined, deps());
    expect(res.ok ? "ok" : res.error.kind).toBe("ok");
    if (!res.ok) return;
    expect(res.value.diff).toContain("-two\n");
    expect(res.value.diff).not.toContain("deleted file");
  });
});
