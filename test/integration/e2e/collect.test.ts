import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { verifyBundle } from "../../../scripts/e2e/bundle.ts";
import { evaluate } from "../../../scripts/e2e/checks.ts";
import type { Run } from "../../../scripts/e2e/fixture.ts";
import { liveCheck } from "../../../scripts/e2e/live-check.ts";
import { localRun } from "../../../scripts/e2e/run.ts";
import { copyStore, type SeedOpts, seedStore } from "../../../scripts/e2e/seed-store.ts";
import { tool } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const RUN = "22222222-2222-4222-8222-222222222222";
const CARD = "CARD-1";
const H = "a".repeat(64);
const PROV = { binary_sha256: H, installer_sha256: H, plugin_sha256: H };

/** The kill limit of each child (s); the longest chain of one test is about 31 children. */
const CHILD_S = 3;

/** A Run that starts each program by the path the test harness resolved for it. */
const testRun: Run = (argv, opts) => {
  const [name, ...rest] = argv;
  let path = name ?? "";
  try {
    path = tool(path);
  } catch {
    // Not a tool the harness resolves: start it by name.
  }
  // hygiene-allow real-deadline: kill limit for one short local child.
  // No global git config, no signing, no hooks from the machine's own HOME.
  const clean = [
    "HOME=/nonexistent",
    "GIT_CONFIG_GLOBAL=/dev/null",
    "GIT_CONFIG_NOSYSTEM=1",
    "GIT_ALLOW_PROTOCOL=file",
  ];
  return localRun([tool("env"), ...clean, path, ...rest], { ...opts, timeout_s: CHILD_S });
};

async function sh(dir: string, ...args: string[]): Promise<string> {
  const r = await testRun(["git", "-C", dir, ...args], { timeout_s: CHILD_S });
  if (r.exit !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
}

/** A repo: base commit, then a landed commit that changes `code` or only a comment. */
async function repo(change: "code" | "comment" | "wrong") {
  const dir = tempDir("collect-repo-");
  await sh(dir, "init", "-q");
  await sh(dir, "config", "user.email", "t@t");
  await sh(dir, "config", "user.name", "t");
  writeFileSync(join(dir, "a.ts"), "// note\nexport const x = 1;\n");
  writeFileSync(join(dir, "check.sh"), "grep -q 'x = 2' a.ts\n");
  await sh(dir, "add", ".");
  await sh(dir, "commit", "-qm", "base");
  const base = await sh(dir, "rev-parse", "HEAD");
  const next = {
    code: "// note\nexport const x = 2;\n",
    wrong: "// note\nexport const x = 3;\n",
    comment: "// a changed note\nexport const x = 1;\n",
  }[change];
  writeFileSync(join(dir, "a.ts"), next);
  await sh(dir, "commit", "-qam", "change");
  const commit = await sh(dir, "rev-parse", "HEAD");
  // The trial checkout holds only the base; the landed commit is on origin.
  await sh(dir, "config", "uploadpack.allowAnySHA1InWant", "true");
  const work = tempDir("collect-work-");
  await sh(work, "init", "-q");
  await sh(work, "config", "user.email", "t@t");
  await sh(work, "config", "user.name", "t");
  await sh(work, "remote", "add", "origin", dir);
  await sh(work, "fetch", "-q", "origin", base);
  await sh(work, "checkout", "-q", "--detach", "FETCH_HEAD");
  return { dir, work, base, commit };
}

async function collect(
  seed: Partial<SeedOpts> & {
    change?: "code" | "comment" | "wrong";
    done?: boolean;
    bundle?: boolean;
  },
) {
  const mod = await import("../../../scripts/e2e/collect.ts").catch(() => null);
  expect(mod?.collectEvidence).toBeDefined();
  const r = await repo(seed.change ?? "code");
  const root = tempDir("collect-");
  const live = join(root, "live.db");
  const tree = await sh(r.dir, "rev-parse", `${r.commit}^{tree}`);
  seedStore(live, { card: CARD, commit: r.commit, tree, ...seed });
  const store = join(root, "copy.db");
  copyStore(live, store);
  const bundleDir = join(root, "bundle");
  const evidence = await mod?.collectEvidence({
    storePath: store,
    card: CARD,
    runId: RUN,
    machine: "m1",
    repo: r.work,
    base: r.base,
    readCard: async () => ({ done: seed.done ?? true }),
    run: testRun,
    hidden: mod.hiddenRunner(testRun, r.work, [tool("sh"), "check.sh"], RUN),
    ...(seed.bundle === false ? {} : { bundleDir }),
    hqHome: join(root, "hq"),
  });
  return { evidence, r, root, bundleDir, store };
}

describe("collectEvidence", () => {
  test("builds Evidence from the store copy, git and the tracker", async () => {
    const { evidence, r } = await collect({});
    expect(evidence).toMatchObject({
      run_id: RUN,
      card_done: true,
      commit: r.commit,
      hidden_on_commit: true,
      hidden_on_base: false,
      session_linked: true,
      verify_linked: true,
      review_linked: true,
      by_bootstrap: false,
      comment_only: false,
      sessions: ["sess-CARD-1"],
    });
    expect(evidence?.pmv).toEqual({
      verdict: "PASS",
      commit: r.commit,
      waived: false,
      open_failures: 0,
    });
    expect(evidence && evaluate(evidence).pass).toBe(true);
  });

  test("writes a bundle with the machine, hashes and session ids", async () => {
    const { bundleDir } = await collect({});
    expect(verifyBundle(bundleDir, "m1")).toEqual({ ok: true });
    expect(verifyBundle(bundleDir, "m2")).toEqual({ ok: false, reason: "machine mismatch" });
    const manifest = JSON.parse(readFileSync(join(bundleDir, "manifest.json"), "utf8"));
    expect(Object.keys(manifest.parts).sort()).toEqual(
      ["evidence", "landing", "pmv", "review", "run", "session", "verify"].sort(),
    );
    const session = JSON.parse(readFileSync(join(bundleDir, "session.json"), "utf8"));
    expect(session.ids).toEqual(["sess-CARD-1"]);
  });

  const negatives: [string, Parameters<typeof collect>[0], string][] = [
    ["a comment-only commit", { change: "comment" }, "not_comment_only"],
    ["a change by the bootstrap session", { sessionName: "bootstrap-1" }, "not_by_bootstrap"],
    ["a red test", { change: "wrong" }, "hidden_passes_on_commit"],
    ["a later failed verify of the tree", { laterVerifyFail: true }, "verify_linked"],
    ["a verify and review of another tree", { rowsTree: "d".repeat(40) }, "verify_linked"],
    ["a card not Done", { done: false }, "card_done"],
    ["a pmv FAIL", { pmv: "FAIL" }, "pmv_pass"],
    ["a waived pmv FAIL", { pmv: "FAIL", waive: true }, "pmv_not_waived"],
    ["a pmv PASS for another commit", { pmvCommit: "c".repeat(40) }, "pmv_same_commit"],
  ];
  for (const [name, seed, failing] of negatives) {
    test(`${name} gives a failing report`, async () => {
      const { evidence } = await collect({ ...seed, bundle: false });
      const verdict = evidence && evaluate(evidence);
      expect(verdict?.pass).toBe(false);
      expect(verdict?.checks.find((c) => c.name === failing)?.ok).toBe(false);
    });
  }

  test("refuses the live devd home and an extra path, and opens nothing", async () => {
    const mod = await import("../../../scripts/e2e/collect.ts");
    const home = tempDir("hq-home-");
    const hq = join(home, ".devd");
    mkdirSync(hq);
    const db = join(hq, "devd.db");
    writeFileSync(db, "not a database");
    const never = async (): Promise<never> => {
      throw new Error("must not run");
    };
    const base = {
      storePath: db,
      card: CARD,
      runId: RUN,
      machine: "m1",
      repo: hq,
      base: "x",
      readCard: never,
      run: testRun,
      hidden: never,
    };
    await expect(mod.collectEvidence({ ...base, env: { HOME: home } })).rejects.toThrow("refused");
    await expect(
      mod.collectEvidence({ ...base, env: { HOME: "/nonexistent" }, hqHome: hq }),
    ).rejects.toThrow("refused");
    expect(readFileSync(db, "utf8")).toBe("not a database");
  });

  test("live-check passes on the bundle and fails when a part is edited", async () => {
    const { bundleDir, root } = await collect({});
    const report = join(root, "report.json");
    writeFileSync(
      report,
      JSON.stringify({
        run_id: RUN,
        provenance: PROV,
        sessions: ["sess-CARD-1"],
        result: { pass: true },
      }),
    );
    const argv = [
      report,
      "--bundle",
      bundleDir,
      "--machine",
      "m1",
      "--run-id",
      RUN,
      "--binary-sha256",
      H,
      "--installer-sha256",
      H,
      "--plugin-sha256",
      H,
    ];
    const lines: string[] = [];
    expect(liveCheck(argv, (s) => lines.push(s))).toBe(0);
    const f = join(bundleDir, "landing.json");
    writeFileSync(f, readFileSync(f, "utf8").replace("a", "b"));
    expect(liveCheck(argv, (s) => lines.push(s))).toBe(1);
  });
});
