/**
 * The GitHub CodeHost against a stub `gh` on PATH: the argv it builds and how it reads
 * the answers. The real gh is never started.
 */
import { describe, expect, test } from "bun:test";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MemoryLogger } from "../../../src/core/log.ts";
import { githubHost } from "../../../src/vcs/github.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv, withPath } from "../../helpers/env.ts";
import { STUB_GH } from "../../helpers/stub-gh.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SHA = "a".repeat(40);
const OLD = "b".repeat(40);

const STUB = `#!/bin/sh
printf '%s\\n' "$*" >> "$STUB_DIR/calls"
case "$1 $2" in
  "pr list") cat "$STUB_DIR/list.json" ;;
  "pr create") cat > "$STUB_DIR/create-body"; echo "https://github.com/o/r/pull/7" ;;
  "pr view") cat "$STUB_DIR/view.json" ;;
  "pr merge") cat > "$STUB_DIR/merge-body"; [ -e "$STUB_DIR/merge-fails" ] && { echo "Head branch was modified" >&2; exit 1; } ;;
esac
exit 0
`;

function setup() {
  const dir = tempDir();
  const bin = join(dir, "bin");
  writeFileSync(join(dir, "calls"), "");
  return { dir, bin };
}

async function hostIn(dir: string, bin: string, script = STUB) {
  await Bun.write(join(bin, "gh"), script);
  chmodSync(join(bin, "gh"), 0o755);
  const clock = new SupervisedClock();
  return githubHost({
    clock,
    logger: new MemoryLogger(clock),
    env: childEnv(dir, { PATH: withPath(bin), STUB_DIR: dir }),
    cwd: dir,
    timeoutMs: () => 10_000,
  });
}

const MERGE_SHA = "c".repeat(40);

const pr = (over: Record<string, unknown> = {}) => ({
  number: 7,
  url: "https://github.com/o/r/pull/7",
  state: "OPEN",
  headRefOid: SHA,
  body: "Body text",
  mergedAt: null,
  mergeCommit: null,
  changedFiles: 2,
  createdAt: "2026-10-12T09:00:00Z",
  ...over,
});

const calls = (dir: string) => readFileSync(join(dir, "calls"), "utf8").trim().split("\n");

describe("the gh CodeHost", () => {
  test("findPr skips closed PRs and reads a merged one with its landing time", async () => {
    const { dir, bin } = setup();
    writeFileSync(
      join(dir, "list.json"),
      JSON.stringify([
        pr({ number: 9, state: "CLOSED" }),
        pr({
          state: "MERGED",
          mergedAt: "2026-10-12T10:00:00Z",
          mergeCommit: { oid: MERGE_SHA },
        }),
      ]),
    );
    const host = await hostIn(dir, bin);
    const found = await host.findPr("devd/A-1");
    expect(found).toEqual({
      ok: true,
      value: {
        number: 7,
        url: "https://github.com/o/r/pull/7",
        state: "merged",
        headSha: SHA,
        body: "Body text",
        mergedAt: Date.parse("2026-10-12T10:00:00Z"),
        mergeCommit: MERGE_SHA,
        changedFiles: 2,
        createdAt: Date.parse("2026-10-12T09:00:00Z"),
      },
    });
    expect(calls(dir)[0]).toStartWith("pr list --head devd/A-1 --state all");
  });

  test("an unmerged PR has no merge commit", async () => {
    const { dir, bin } = setup();
    writeFileSync(join(dir, "list.json"), JSON.stringify([pr()]));
    const host = await hostIn(dir, bin);
    const found = await host.findPr("devd/A-1");
    expect(found.ok && found.value?.mergeCommit).toBeNull();
  });

  test("a 64-hex merge commit is read as given", async () => {
    const { dir, bin } = setup();
    const oid = "e".repeat(64);
    writeFileSync(
      join(dir, "list.json"),
      JSON.stringify([
        pr({ state: "MERGED", mergedAt: "2026-10-12T10:00:00Z", mergeCommit: { oid } }),
      ]),
    );
    const host = await hostIn(dir, bin);
    const found = await host.findPr("devd/A-1");
    expect(found.ok && found.value?.mergeCommit).toBe(oid);
  });

  test("openPr passes the body on stdin and reads the new PR back", async () => {
    const { dir, bin } = setup();
    writeFileSync(join(dir, "list.json"), JSON.stringify([pr()]));
    const host = await hostIn(dir, bin);
    const opened = await host.openPr({
      branch: "devd/A-1",
      base: "main",
      title: "Add the parser",
      body: "Line one\nLine two",
    });
    expect(opened.ok && opened.value.number).toBe(7);
    expect(calls(dir)[0]).toBe(
      "pr create --head devd/A-1 --base main --title Add the parser --body-file -",
    );
    expect(readFileSync(join(dir, "create-body"), "utf8")).toBe("Line one\nLine two");
  });

  test("merge matches the head commit; a refused merge is an error", async () => {
    const { dir, bin } = setup();
    writeFileSync(
      join(dir, "view.json"),
      JSON.stringify(pr({ state: "MERGED", mergedAt: "2026-10-12T10:00:00Z" })),
    );
    const host = await hostIn(dir, bin);
    const merged = await host.merge(7, SHA, { subject: "Add the parser", body: "Body" });
    expect(merged.ok && merged.value.state).toBe("merged");
    expect(calls(dir)[0]).toBe(
      `pr merge 7 --squash --match-head-commit ${SHA} --subject Add the parser --body-file -`,
    );
    expect(readFileSync(join(dir, "merge-body"), "utf8")).toBe("Body");

    writeFileSync(join(dir, "merge-fails"), "");
    const refused = await host.merge(7, OLD, { subject: "Add the parser", body: "Body" });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error.detail).toContain("Head branch was modified");
  });
});

const FIXTURES = join(import.meta.dir, "../../fixtures/github");
const fixture = (name: string) => readFileSync(join(FIXTURES, name), "utf8");
const parsed = (name: string) => JSON.parse(fixture(name));

const A = "a".repeat(40);
const CHILD_MS = 10_000;

type Stubbed = { dir: string; host: Awaited<ReturnType<typeof hostIn>> };

/** The api stub with `files` (name -> text) in its directory. */
async function api(files: Record<string, string>): Promise<Stubbed> {
  const { dir, bin } = setup();
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  const host = await hostIn(dir, bin, STUB_GH);
  expect(typeof host.prState).toBe("function");
  expect(typeof host.checksAt).toBe("function");
  expect(typeof host.branchRules).toBe("function");
  expect(typeof host.branchProtection).toBe("function");
  return { dir, host };
}

const unreadable = expect.objectContaining({ kind: "unreadable", detail: expect.any(String) });

describe("the gh CodeHost: prState", () => {
  test("parses a merged PR and an open one", async () => {
    const t = await api({ "pr-state.out": fixture("pr-view.json") });
    expect(typeof t.host.prState).toBe("function");
    expect(await t.host.prState(7)).toEqual({
      kind: "read",
      value: {
        headSha: A,
        mergeStateStatus: "CLEAN",
        reviewDecision: "APPROVED",
        autoMerge: true,
        state: "merged",
        mergedBy: "octo",
        mergeCommit: MERGE_SHA,
      },
    });
    expect(calls(t.dir)[0]).toBe(
      "pr view 7 --json headRefOid,mergeStateStatus,reviewDecision,autoMergeRequest,state,mergedBy,mergeCommit",
    );
    const open = await api({ "pr-state.out": fixture("pr-view-open.json") });
    expect(await open.host.prState(7)).toEqual({
      kind: "read",
      value: {
        headSha: A,
        mergeStateStatus: "BLOCKED",
        reviewDecision: "",
        autoMerge: false,
        state: "open",
        mergedBy: null,
        mergeCommit: null,
      },
    });
  });

  test("a failed exit, a body that is not JSON and a missing field are unreadable", async () => {
    const { headRefOid: _drop, ...noHead } = parsed("pr-view.json");
    for (const files of [
      { "pr-state.out": "", "pr-state.exit": "1" },
      { "pr-state.out": "not json" },
      { "pr-state.out": JSON.stringify(noHead) },
    ]) {
      expect(await (await api(files)).host.prState(7)).toEqual(unreadable);
    }
  });
});

describe("the gh CodeHost: checksAt", () => {
  const RUNS = `runs-${A}`;
  const STATUS = `status-${A}`;
  const all = (over: Record<string, string> = {}) => ({
    [`${RUNS}.out`]: fixture("check-runs.json"),
    [`${STATUS}.out`]: fixture("statuses.json"),
    ...over,
  });
  const latest = (results: { name: string; id: number; state: string }[], name: string) =>
    results.filter((r) => r.name === name).sort((x, y) => y.id - x.id)[0]?.state;

  test("reads both sources over every page, check runs first, by id", async () => {
    const t = await api(all());
    expect(typeof t.host.checksAt).toBe("function");
    const res = await t.host.checksAt(A);
    expect(res).toEqual({
      kind: "read",
      value: [
        { source: "check-run", id: 4, name: "ci", state: "success", sha: A },
        { source: "check-run", id: 6, name: "build", state: "pending", sha: A },
        { source: "check-run", id: 7, name: "lint", state: "failure", sha: A },
        { source: "check-run", id: 9, name: "ci", state: "pending", sha: A },
        { source: "status", id: 11, name: "deploy", state: "pending", sha: A },
        { source: "status", id: 12, name: "docs", state: "success", sha: A },
        { source: "status", id: 13, name: "legacy", state: "failure", sha: A },
      ],
    });
    expect(calls(t.dir)).toEqual([
      `api --paginate --slurp repos/{owner}/{repo}/commits/${A}/check-runs?per_page=100&filter=all`,
      `api --paginate --slurp repos/{owner}/{repo}/commits/${A}/status?per_page=100`,
    ]);
  });

  test("a failed rerun with a greater id leaves the latest ci not success", async () => {
    const runs = parsed("check-runs.json");
    runs[0].check_runs[0] = { id: 9, name: "ci", status: "completed", conclusion: "failure" };
    const t = await api(all({ [`${RUNS}.out`]: JSON.stringify(runs) }));
    const res = await t.host.checksAt(A);
    expect(res.kind === "read" && latest(res.value, "ci")).toBe("failure");
  });

  test("an unfinished rerun listed first leaves the latest ci pending", async () => {
    const res = await (await api(all())).host.checksAt(A);
    expect(res.kind === "read" && latest(res.value, "ci")).toBe("pending");
  });

  test("a failed exit or a body that is not JSON, in either source, is unreadable", async () => {
    for (const over of [
      { [`${RUNS}.exit`]: "1" },
      { [`${STATUS}.exit`]: "1" },
      { [`${RUNS}.out`]: "nope" },
      { [`${STATUS}.out`]: "nope" },
      { [`${RUNS}.out`]: JSON.stringify([{ total_count: 0 }]) },
      { [`${STATUS}.out`]: JSON.stringify([{ total_count: 0 }]) },
    ]) {
      expect(await (await api(all(over))).host.checksAt(A)).toEqual(unreadable);
    }
  });

  test("fewer or more results than total_count, or pages that disagree, are unreadable", async () => {
    type Page = { total_count: number };
    const mutate = (name: string, edit: (pages: Page[]) => void) => {
      const pages: Page[] = parsed(name);
      edit(pages);
      return JSON.stringify(pages);
    };
    const sources: { file: string; key: string }[] = [
      { file: "check-runs.json", key: RUNS },
      { file: "statuses.json", key: STATUS },
    ];
    const cases: Record<string, string>[] = [];
    for (const { file, key } of sources) {
      const second = (p: Page[]) => p[1] ?? p[0] ?? { total_count: 0 };
      cases.push(
        {
          [`${key}.out`]: mutate(file, (p) => {
            for (const x of p) x.total_count += 1;
          }),
        },
        {
          [`${key}.out`]: mutate(file, (p) => {
            for (const x of p) x.total_count -= 1;
          }),
        },
        {
          [`${key}.out`]: mutate(file, (p) => {
            second(p).total_count += 1;
          }),
        },
        { [`${key}.out`]: "[]" },
      );
    }
    for (const over of cases) {
      expect(await (await api(all(over))).host.checksAt(A)).toEqual(unreadable);
    }
  });

  test("the stub refuses a check-run request without filter=all", async () => {
    const t = await api(all());
    const res = await exec({
      cmd: "gh",
      args: [
        "api",
        "--paginate",
        "--slurp",
        `repos/{owner}/{repo}/commits/${A}/check-runs?per_page=100`,
      ],
      purpose: "test: stub gh without filter=all",
      timeoutMs: CHILD_MS,
      env: childEnv(t.dir, { PATH: withPath(join(t.dir, "bin")), STUB_DIR: t.dir }),
    });
    expect(res.exitCode).not.toBe(0);
  });
});

describe("the gh CodeHost: branch rules and protection", () => {
  test("branchRules reads the list, an empty list, and a refusal as unreadable", async () => {
    const some = await api({ "rules-main.out": fixture("rules.json") });
    expect(await some.host.branchRules("main")).toEqual({
      kind: "read",
      value: [
        { type: "deletion", parameters: null },
        {
          type: "required_status_checks",
          parameters: { required_status_checks: [{ context: "ci" }] },
        },
      ],
    });
    expect(calls(some.dir)[0]).toBe("api repos/{owner}/{repo}/rules/branches/main");
    const none = await api({ "rules-main.out": fixture("rules-empty.json") });
    expect(await none.host.branchRules("main")).toEqual({ kind: "read", value: [] });
    const denied = await api({
      "rules-main.out": fixture("forbidden.json"),
      "rules-main.exit": "1",
      "rules-main.err": "gh: Resource not accessible by integration (HTTP 403)\n",
    });
    expect(await denied.host.branchRules("main")).toEqual(unreadable);
    for (const files of [{ "rules-main.out": "nope" }, { "rules-main.out": '[{"x":1}]' }]) {
      expect(await (await api(files)).host.branchRules("main")).toEqual(unreadable);
    }
  });

  const protectionOf = (out: string, exit = "0", err = "") =>
    api({ "protection.out": out, "protection.exit": exit, "protection.err": err });

  test("200 responses give the required checks and review count", async () => {
    const both = await protectionOf(fixture("protection-both.json"));
    expect(await both.host.branchProtection("main")).toEqual({
      kind: "read",
      value: { requiredChecks: ["ci", "lint"], requiredReviews: 2 },
    });
    expect(calls(both.dir)[0]).toBe("api repos/{owner}/{repo}/branches/main/protection");
    expect(
      await (await protectionOf(fixture("protection-checks-only.json"))).host.branchProtection(
        "main",
      ),
    ).toEqual({
      kind: "read",
      value: { requiredChecks: ["ci"], requiredReviews: 0 },
    });
    expect(
      await (await protectionOf(fixture("protection-reviews-only.json"))).host.branchProtection(
        "main",
      ),
    ).toEqual({
      kind: "read",
      value: { requiredChecks: [], requiredReviews: 1 },
    });
    expect(
      await (await protectionOf(fixture("protection-neither.json"))).host.branchProtection("main"),
    ).toEqual({
      kind: "read",
      value: { requiredChecks: [], requiredReviews: 0 },
    });
  });

  test("only a 404 saying the branch is not protected gives none", async () => {
    const notProtected = await protectionOf(
      fixture("protection-404.json"),
      "1",
      "gh: Branch not protected (HTTP 404)\n",
    );
    expect(typeof notProtected.host.branchProtection).toBe("function");
    expect(await notProtected.host.branchProtection("main")).toEqual({ kind: "none" });
    const refused: [string, string][] = [
      [fixture("protection-404-other.json"), "gh: Not Found (HTTP 404)\n"],
      [fixture("forbidden.json"), "gh: Resource not accessible by integration (HTTP 403)\n"],
      ['{"message":"Server Error","status":"500"}', "gh: Server Error (HTTP 500)\n"],
      ["", "gh: could not connect\n"],
    ];
    for (const [out, err] of refused) {
      expect(await (await protectionOf(out, "1", err)).host.branchProtection("main")).toEqual(
        unreadable,
      );
    }
  });

  test("a non-JSON body, or a present section missing its fields, is unreadable", async () => {
    const noContexts = parsed("protection-checks-only.json");
    delete noContexts.required_status_checks.contexts;
    const noCount = parsed("protection-both.json");
    noCount.required_pull_request_reviews = {};
    for (const out of ["nope", JSON.stringify(noContexts), JSON.stringify(noCount)]) {
      expect(await (await protectionOf(out)).host.branchProtection("main")).toEqual(unreadable);
    }
  });
});
