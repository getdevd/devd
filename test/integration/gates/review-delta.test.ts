import { describe, expect, test } from "bun:test";
import { readChange } from "../../../src/gates/review/change.ts";
import { realDeps } from "../../helpers/env.ts";
import { GitRepo } from "../../helpers/git-repo.ts";

const deps = () => realDeps({});

/** A repo on branch `work`: a.ts and b.ts changed in the first commit, a second round to come. */
async function branch() {
  const repo = await GitRepo.create({ "a.ts": "a\n", "b.ts": "b\n", "c.ts": "c\n" });
  await repo.git(["checkout", "-q", "-b", "work"]);
  repo.write("a.ts", "a1\n");
  repo.write("b.ts", "b1\n");
  repo.write("c.ts", "c1\n");
  await repo.commitAll("round one");
  const first = await readChange(repo.dir, "main", deps());
  if (!first.ok) throw new Error("first read");
  return { repo, first: first.value };
}

describe("readChange with a delta base", () => {
  test("reads the change since that tree and inlines the touched and the cited files", async () => {
    const { repo, first } = await branch();
    expect(first.delta ?? null).toBeNull();
    repo.write("b.ts", "b1\nb2\n");
    await repo.commitAll("round two");
    const read = await readChange(repo.dir, "main", deps(), () => first.headTree);
    if (!read.ok) throw new Error("read");
    const delta = read.value.delta;
    expect(delta?.base).toBe(first.headTree);
    expect(delta?.paths).toEqual(["b.ts"]);
    expect([...(delta?.lines.get("b.ts") ?? [])]).toEqual([2]);
    const mod = await import("../../../src/gates/review/change.ts");
    expect(mod.inlineDelta).toBeDefined();
    const inlined = await mod.inlineDelta(repo.dir, read.value, ["c.ts", "gone.ts"], deps());
    if (!inlined.ok) throw new Error("inline");
    expect(inlined.value.files.map((f) => f.path)).toEqual(["b.ts", "c.ts"]);
    expect(inlined.value.omitted).toEqual(["gone.ts (deleted)"]);
  });

  test("a delta base from another base commit is not asked for: the caller gives none", async () => {
    const { repo, first } = await branch();
    let asked = "";
    const read = await readChange(repo.dir, "main", deps(), (base) => {
      asked = base;
      return null;
    });
    if (!read.ok) throw new Error("read");
    expect(asked).toBe(first.baseCommit);
    expect(read.value.delta ?? null).toBeNull();
    expect(read.value.files.map((f) => f.path)).toEqual(["a.ts", "b.ts", "c.ts"]);
  });

  test("the same tree is a valid, empty delta", async () => {
    const { repo, first } = await branch();
    const read = await readChange(repo.dir, "main", deps(), () => first.headTree);
    if (!read.ok) throw new Error("read");
    expect(read.value.delta?.diff).toBe("");
    expect(read.value.delta?.paths).toEqual([]);
  });

  test("an unreadable delta base tree falls back to the full review with a reason", async () => {
    const { repo } = await branch();
    const read = await readChange(repo.dir, "main", deps(), () => "f".repeat(40));
    if (!read.ok) throw new Error("read");
    expect(read.value.delta ?? null).toBeNull();
    expect(read.value.deltaFallback).toBeDefined();
    expect(read.value.files.map((f) => f.path)).toEqual(["a.ts", "b.ts", "c.ts"]);
  });

  test("a delta diff over the diff limit falls back to the full review", async () => {
    const { repo } = await branch();
    repo.write("big.txt", "x\n".repeat(600 * 1024));
    await repo.commitAll("a large file");
    const reviewed = await repo.git(["rev-parse", "HEAD^{tree}"]);
    await repo.git(["rm", "-q", "big.txt"]);
    await repo.commitAll("remove it again");
    const read = await readChange(repo.dir, "main", deps(), () => reviewed);
    if (!read.ok) throw new Error("read");
    expect(read.value.delta ?? null).toBeNull();
    expect(read.value.deltaFallback).toBeDefined();
    expect(read.value.files.map((f) => f.path)).toEqual(["a.ts", "b.ts", "c.ts"]);
  });
});
