import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { CardId } from "../../../src/core/ids.ts";
import { LOCAL_SUPERVISION } from "../../../src/sessions/local-supervisor.ts";
import { startVerifier } from "../../../src/tick/verify-landed.ts";
import { addLiveTl } from "../../helpers/live-tl.ts";
import { C1, NOW, world } from "../../helpers/verify-landed-world.ts";

describe("verifyLanded: team lead of the verifier", () => {
  test("a landing with no live team lead says why no verifier started", async () => {
    const w = world();
    w.engineer();
    w.land(C1);
    w.store.recordSessionExit("test-tl-p", null);
    await w.run();
    expect(w.spawned).toHaveLength(0);
    expect(w.errors().join("\n")).toContain("no live team lead for p");
    // The same cause on the next pass is one note, not a second error.
    const before = w.errors().length;
    await w.run();
    expect(w.errors()).toHaveLength(before);
  });

  test("fleet and local handoffs on the same store launch only the local verifier", async () => {
    const w = world();
    const session = w.engineer();
    w.store.appendEvent(LOCAL_SUPERVISION, { session, card: "A-1", project: "p" });
    w.land(C1);

    await Promise.all([
      w.run(),
      startVerifier(
        w.ctx,
        "p",
        "A-1",
        C1,
        w.ctx.config.projects?.p?.repo ?? process.cwd(),
        w.store.newestLanding("A-1"),
        [2, 3],
        "local",
      ),
    ]);

    expect(w.spawned).toHaveLength(1);
    const argv = w.spawned[0] ?? [];
    expect(argv[argv.indexOf("--machine") + 1]).toBe("hq");
    expect(argv).not.toContain("--no-hq");
  });

  test.each(["worker", "hq"])(
    "a local handoff without a team lead stays on hq whatever machine holds the retained %s worktree",
    async (machine) => {
      const w = world();
      w.engineer();
      w.land(C1);
      w.store.recordSessionExit("test-tl-p", null);
      w.store.recordWorktree({
        card_id: "A-1",
        machine,
        path: "/retained",
        branch: "feature",
        created_at: NOW,
        retained: true,
      });
      await startVerifier(
        w.ctx,
        "p",
        "A-1",
        C1,
        w.ctx.config.projects?.p?.repo ?? process.cwd(),
        w.store.newestLanding("A-1"),
        [2, 3],
        "local",
      );
      expect(w.spawned).toHaveLength(1);
      const argv = w.spawned[0] ?? [];
      expect(argv.filter((arg) => arg === "--machine")).toHaveLength(1);
      expect(argv[argv.indexOf("--machine") + 1]).toBe("hq");
      expect(argv).not.toContain("--no-hq");
      expect(argv[argv.indexOf("--expect-landing-commit") + 1]).toBe(C1);
      // The verifier has its own checkout: the retained worktree is never named.
      expect(argv).not.toContain("--worktree");
    },
  );

  test("a live team lead of another project of the connection that names the repo admits it", async () => {
    const w = world();
    const p = w.ctx.config.projects?.p;
    expect(p).toBeDefined();
    if (p === undefined) return;
    w.ctx.config.projects = { ...w.ctx.config.projects, q: { ...p } };
    addLiveTl(w.store, ["q"], 1_800_000_000_000, w.runner);
    w.engineer();
    w.land(C1);
    w.store.recordSessionExit("test-tl-p", null);
    await w.run();
    expect(w.spawned).toHaveLength(1);
    const argv = w.spawned[0] ?? [];
    // The admitting lead comes from q. The session and its config still belong to p.
    expect(argv[argv.indexOf("--project") + 1]).toBe("p");
  });

  test.each([
    { landed: ["app"], snapshot: [] },
    {
      landed: ["app", "docs"],
      snapshot: [
        { repo_key: "app", commit_sha: C1 },
        { repo_key: "docs", commit_sha: "b".repeat(40) },
      ],
    },
  ])(
    "the automatic verifier checks the landed repositories $landed",
    async ({ landed, snapshot }) => {
      const w = world();
      const p = w.ctx.config.projects?.p;
      if (p === undefined) throw new Error("missing project p");
      const docs = join(p.repo, "docs");
      w.ctx.config.projects = {
        p: { ...p, repos: { app: { path: p.repo }, docs: { path: docs } } },
      };
      const card = CardId.parse("A-1");
      w.engineer("app");
      w.store.recordMerge({ card_id: card, repo: p.repo, merge_time: 1, card_class: "1-3" });
      w.store.recordLanding(card, C1);
      w.store.appendEvent("card.landed", {
        card,
        connection: "c",
        seq: 1,
        commit: C1,
        repo: p.repo,
        project: "p",
        repos: [...snapshot],
      });
      w.store.setCardRepos(card, [{ repo_key: "docs", clone_root: docs }]);
      await w.run();
      expect(w.spawned).toHaveLength(1);
      const argv = w.spawned[0] ?? [];
      expect(argv.flatMap((arg, i) => (arg === "--repo" ? [argv[i + 1]] : []))).toEqual([
        ...landed,
      ]);
    },
  );

  test("the named repo comes from the build when the latest verifier was started in another project", async () => {
    const w = world();
    const p = w.ctx.config.projects?.p;
    if (p === undefined) throw new Error("missing project p");
    w.ctx.config.projects = {
      p: { ...p, repos: { app: { path: p.repo }, docs: { path: join(p.repo, "docs") } } },
      q: { ...p },
    };
    w.engineer("app");
    w.land(C1);
    const id = crypto.randomUUID();
    w.store.insertSession({
      session_id: id,
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      handle: id,
      project: "q",
      cwd: p.repo,
      machine: "hq",
      runtime: "fake",
      verifier: true,
      started_at: 2_000,
      status: "gone",
    });
    await w.run();
    expect(w.spawned).toHaveLength(1);
    const argv = w.spawned[0] ?? [];
    expect(argv[argv.indexOf("--project") + 1]).toBe("p");
    expect(argv[argv.indexOf("--repo") + 1]).toBe("app");
  });
});
