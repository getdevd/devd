import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { GitRunnerFactory } from "../../../src/vcs/git.ts";
import { childEnv } from "../../helpers/env.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const USAGE = { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 };
const RECIPE = ".devd/release.md";

type Authority = "owner" | "em";

/** A repo config of the project, in a temp folder. */
function repoOf(authority: Authority): string {
  const repo = tempDir();
  mkdirSync(join(repo, ".devd"), { recursive: true });
  writeFileSync(
    join(repo, ".devd", "config.json"),
    JSON.stringify({
      lint: ["l"],
      test: ["t"],
      test_report: "r.xml",
      release: { mode: "ask", authority },
    }),
  );
  return repo;
}

const COMMIT = "c".repeat(40);
const RECIPE_OK = ["prepare", "run", "deployed", "verified", "rollback"]
  .map((s) => `## ${s}\n\nMARK-${s}\n`)
  .join("\n");

/** A git whose clone makes the folder, with the recipe in it when `recipe` is set. */
function cloneGit(recipe: string | null): GitRunnerFactory {
  return () => async (req) => {
    if (req.args[0] === "clone") {
      const dest = String(req.args.at(-1));
      mkdirSync(join(dest, ".devd"), { recursive: true });
      if (recipe !== null) writeFileSync(join(dest, RECIPE), recipe);
    }
    return ok({ exitCode: 0, stdout: req.args[0] === "remote" ? "url\n" : "", stderr: "" });
  };
}

function world(authority: Authority = "owner", recipe: string | null = RECIPE_OK) {
  const repo = repoOf(authority);
  const commit = COMMIT;
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  const worker = { hq: { host: "h", user: "u", key: "/k" } };
  const saveConfig = (extra: object = {}) =>
    writeFileSync(
      join(home, ".devd", "config.json"),
      JSON.stringify({ claude_model: "m", projects: { p: { repo } }, ...extra }),
    );
  saveConfig();
  const clock = new FakeClock(1_000);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const session = (id: string, role: "em" | "tl") =>
    store.insertSession({
      session_id: id,
      name: id,
      role,
      card_id: null,
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: "/w",
      status: "running",
      started_at: 1,
    });
  session("em1", "em");
  session("tl1", "tl");
  const fake = new FakeSessionRunner(async () => ({ code: 0, out: "", err: "" }));
  let out = "";
  let errText = "";
  const depsOf = (role: string): CliDeps => {
    const never = () => {
      throw new Error("never reached");
    };
    return {
      clock,
      env: childEnv(home, { DEVD_ROLE: role }),
      cwd: "/nonexistent",
      out: (t) => {
        out += t;
      },
      err: (t) => {
        errText += t;
      },
      which: () => null,
      tracker: never,
      reviewer: never,
      verifyResults: storedVerifyResults,
      runner: fake.factory(),
      git: cloneGit(recipe),
      codeHost: never,
      readStdin: async () => "",
    };
  };
  /** An ask of the EM to the owner, and an owner reply to it. */
  const ask = (text: string, opts: { from?: string; to?: string; class?: string } = {}) =>
    store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: opts.from ?? "em1",
      to: opts.to ?? "owner",
      text,
      class: opts.class ?? "goal",
    });
  const reply = (id: number, text: string, from = "owner", to = "em1") =>
    store.addMessage({ kind: "session-answer", type: "message", from, to, text, reply_to: id });
  const events = (kind: string) => store.eventsOfKind(kind).map((e) => e.data);
  const run = async (argv: string[], role = "em") => {
    const mod = await import("../../../src/cli/release.ts").catch(() => null);
    expect(mod?.releaseCommand).toBeDefined();
    return (await mod?.releaseCommand(argv, depsOf(role))) ?? -1;
  };
  const start = (c = commit) => run(["run", "--project", "p", "--commit", c]);
  const exec = (id: string) => run(["exec", id]);
  const messagesToEm = () => store.pendingMessages(["em"]).map((m) => m.text);
  return {
    home,
    commit,
    repo,
    fake,
    store,
    ask,
    reply,
    events,
    start,
    exec,
    run,
    messagesToEm,
    saveConfig,
    worker,
    out: () => out,
    err: () => errText,
  };
}

type World = ReturnType<typeof world>;

const askText = (w: World, n = 7) => `release p ${w.commit.slice(0, n)} to production?`;

describe("devd release run: the gate refuses and starts nothing", () => {
  const refused = (w: World, code: number, text: string) => {
    expect(code).not.toBe(0);
    expect(w.err()).toContain(text);
    expect(w.events("release.started")).toHaveLength(0);
    expect(w.fake.detached).toHaveLength(0);
  };

  test("with no owner reply", async () => {
    const w = world();
    w.ask(askText(w));
    refused(w, await w.start(), "no recorded yes");
  });

  test("when the reply is no", async () => {
    const w = world();
    w.reply(w.ask(askText(w)), "no");
    refused(w, await w.start(), "no recorded yes");
  });

  test("for an ask about another commit", async () => {
    const w = world();
    w.reply(w.ask(`release p ${"0".repeat(7)} now`), "yes");
    refused(w, await w.start(), "no recorded yes");
  });

  test("for an ask about another project", async () => {
    const w = world();
    w.reply(w.ask(`release q ${w.commit.slice(0, 7)} now`), "yes");
    refused(w, await w.start(), "no recorded yes");
  });

  test("for an ask of class money", async () => {
    const w = world();
    w.reply(w.ask(askText(w), { class: "money" }), "yes");
    refused(w, await w.start(), "no recorded yes");
  });

  test("for an ask text that does not start with release and the project", async () => {
    const w = world();
    w.reply(w.ask(`please release p ${w.commit.slice(0, 7)}`), "yes");
    refused(w, await w.start(), "no recorded yes");
  });

  test("for release and the project only inside a longer line", async () => {
    const w = world();
    w.reply(w.ask(`RELEASE\nplease release p ${w.commit}\n`), "yes");
    refused(w, await w.start(), "no recorded yes");
  });

  test("for a commit prefix of 6 characters", async () => {
    const w = world();
    w.reply(w.ask(askText(w, 6)), "yes");
    refused(w, await w.start(), "no recorded yes");
  });

  test("for a reply from someone who is not the owner", async () => {
    const w = world();
    w.reply(w.ask(askText(w)), "yes", "auto:owner");
    refused(w, await w.start(), "no recorded yes");
  });

  test("for an ask from a session that is not an EM", async () => {
    const w = world();
    w.reply(w.ask(askText(w), { from: "tl1" }), "yes", "owner", "tl1");
    refused(w, await w.start(), "no recorded yes");
  });

  test("for an ask to someone who is not the owner", async () => {
    const w = world();
    w.reply(w.ask(askText(w), { to: "tl1" }), "yes", "tl1", "em1");
    refused(w, await w.start(), "no recorded yes");
  });

  test("for an ask that an earlier release already used", async () => {
    const w = world();
    w.reply(w.ask(askText(w)), "yes");
    expect(await w.start()).toBe(0);
    const [started] = w.events("release.started");
    w.store.appendEvent("release.finished", { run: String(started?.run), report: "done" });
    w.fake.detached.length = 0;
    expect(await w.start()).not.toBe(0);
    expect(w.err()).toContain("no recorded yes");
    expect(w.events("release.started")).toHaveLength(1);
    expect(w.fake.detached).toHaveLength(0);
  });

  test("for a TL, naming the EM", async () => {
    const w = world("em");
    refused(w, await w.run(["run", "--project", "p", "--commit", w.commit], "tl"), "the EM");
  });

  test("on a worker, naming HQ", async () => {
    const w = world("em");
    w.saveConfig(w.worker);
    refused(w, await w.start(), "HQ");
  });
});

describe("devd release run: a valid yes or authority em starts one run", () => {
  test.each(["yes", "YES", "Yes, go ahead"])("owner reply %p", async (text) => {
    const w = world();
    const id = w.ask(askText(w));
    w.reply(id, text);
    expect(await w.start()).toBe(0);
    const started = w.events("release.started");
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ project: "p", commit: w.commit, ask: id });
    expect(w.fake.detached).toEqual([["release", "exec", String(started[0]?.run)]]);
    expect(w.out().trim()).toBe(String(started[0]?.run));
  });

  test("a header line before the release line still matches", async () => {
    const w = world();
    const id = w.ask(`RELEASE\nrelease p ${w.commit}\n`);
    w.reply(id, "yes");
    expect(await w.start()).toBe(0);
    expect(w.events("release.started")[0]).toMatchObject({ ask: id });
  });

  test("authority em needs no owner message", async () => {
    const w = world("em");
    expect(await w.start()).toBe(0);
    expect(w.events("release.started")).toHaveLength(1);
    expect(w.fake.detached).toHaveLength(1);
  });

  test("a second run waits for the end of the first, then needs a new ask", async () => {
    const w = world();
    w.reply(w.ask(askText(w)), "yes");
    expect(await w.start()).toBe(0);
    expect(await w.start()).not.toBe(0);
    expect(w.err()).toContain("unfinished");
    expect(w.events("release.started")).toHaveLength(1);
    const [first] = w.events("release.started");
    w.store.appendEvent("release.finished", { run: String(first?.run), report: "ok" });
    w.reply(w.ask(askText(w, 10)), "yes");
    expect(await w.start()).toBe(0);
    expect(w.events("release.started")).toHaveLength(2);
    expect(w.fake.detached).toHaveLength(2);
  });
});

/** Starts a run of a world and returns its id. */
async function started(w: World): Promise<string> {
  expect(await w.start()).toBe(0);
  return String(w.events("release.started")[0]?.run);
}

describe("devd release exec", () => {
  const stopped = (w: World, reason: string) => {
    const stops = w.events("release.stopped");
    expect(stops).toHaveLength(1);
    expect(stops[0]?.reason).toBe(reason);
    expect(w.events("release.finished")).toHaveLength(0);
    const told = w.messagesToEm().filter((t) => t.includes("p") && t.includes(reason));
    expect(told).toHaveLength(1);
  };

  test("a normal reply gives one release.finished and one once call", async () => {
    const w = world("em");
    const id = await started(w);
    w.fake.onceResult = ok({ value: { report: "MARK-OK" }, usage: USAGE });
    expect(await w.exec(id)).toBe(0);
    expect(w.events("release.finished")).toEqual([{ run: id, report: "MARK-OK" }]);
    expect(w.events("release.stopped")).toHaveLength(0);
    expect(w.fake.onceRequests).toHaveLength(1);
    const req = w.fake.onceRequests[0];
    expect(req?.prompt).toContain(RECIPE_OK);
    expect(req?.timeoutMs).toBe(7_200_000);
    expect(Reflect.get(req ?? {}, "env")).toEqual({ DEVD_ROLE: "release" });
    expect(String(req?.cwd)).toContain(join("release", "p", id, "clone"));
  });

  test("the once request adds no credential variable", async () => {
    const w = world("em");
    const id = await started(w);
    w.fake.onceResult = ok({ value: { report: "r" }, usage: USAGE });
    await w.exec(id);
    const env = Reflect.get(w.fake.onceRequests[0] ?? {}, "env");
    expect(Object.keys(env)).toEqual(["DEVD_ROLE"]);
  });

  test("exceeding the time cap gives reason cap", async () => {
    const w = world("em");
    const id = await started(w);
    w.fake.onceResult = err({ kind: "once-failed", detail: "timed out after 7200000 ms" });
    expect(await w.exec(id)).toBe(0);
    stopped(w, "cap");
    expect(w.fake.onceRequests).toHaveLength(1);
  });

  test("a failed result gives reason failed", async () => {
    const w = world("em");
    const id = await started(w);
    w.fake.onceResult = err({ kind: "once-failed", detail: "the model refused" });
    expect(await w.exec(id)).toBe(0);
    stopped(w, "failed");
  });

  test("a throw gives reason error", async () => {
    const w = world("em");
    const id = await started(w);
    w.fake.onceResult = null; // the fake throws when it is called with no result
    expect(await w.exec(id)).toBe(0);
    stopped(w, "error");
  });

  test("no recipe stops with no recipe and makes no once call", async () => {
    const w = world("em", null);
    const id = await started(w);
    expect(await w.exec(id)).toBe(0);
    stopped(w, "error");
    expect(w.events("release.stopped")[0]?.detail).toBe("no recipe");
    expect(w.fake.onceRequests).toHaveLength(0);
  });

  test("a run that another process already claimed is not run twice", async () => {
    const w = world("em");
    const id = await started(w);
    w.fake.onceResult = ok({ value: { report: "r" }, usage: USAGE });
    const [first, second] = await Promise.all([w.exec(id), w.exec(id)]);
    expect([first, second].sort()).toEqual([0, 1]);
    expect(w.fake.onceRequests).toHaveLength(1);
    expect(w.events("release.finished")).toHaveLength(1);
  });

  test("a run folder that cannot be made ends the run with reason error", async () => {
    const w = world("em");
    const id = await started(w);
    // A file where the release folder belongs makes any run folder impossible.
    writeFileSync(join(w.home, ".devd", "release"), "x");
    expect(await w.exec(id)).toBe(0);
    expect(w.fake.onceRequests).toHaveLength(0);
    expect(w.events("release.stopped").map((e) => e.reason)).toEqual(["error"]);
  });

  test("a run that has ended is not run again", async () => {
    const w = world("em");
    const id = await started(w);
    w.fake.onceResult = ok({ value: { report: "r" }, usage: USAGE });
    await w.exec(id);
    expect(await w.exec(id)).not.toBe(0);
    expect(w.fake.onceRequests).toHaveLength(1);
    expect(w.events("release.finished")).toHaveLength(1);
  });

  test("status shows the run as running, then finished", async () => {
    const w = world("em");
    const id = await started(w);
    await w.run(["status", "--project", "p"]);
    expect(w.out()).toContain(`run ${id} commit ${w.commit} running`);
    w.fake.onceResult = ok({ value: { report: "r" }, usage: USAGE });
    await w.exec(id);
    await w.run(["status", "--project", "p"]);
    expect(w.out()).toContain(`run ${id} commit ${w.commit} finished`);
  });
});
