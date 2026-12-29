import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { releaseCommand } from "../../../src/cli/release.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { GitRunner } from "../../../src/vcs/git.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const oid = (n: number) => n.toString(16).padStart(2, "0").repeat(20);
/** The local history, oldest first: the deployed commit, then the head. */
const HISTORY = [oid(1), oid(2)];
const READ_ONLY = new Set(["rev-parse", "rev-list", "merge-base"]);

const bare = (rev: string) => rev.replace(/\^\{commit\}$/, "");
const idx = (rev: string) => HISTORY.indexOf(bare(rev));
const reply = (code: number, text = "") => ok({ exitCode: code, stdout: text, stderr: "" });

/** The answer of the scripted git to one read-only command. */
function answer(cmd: string, rest: readonly string[]) {
  if (cmd === "rev-parse") {
    const rev = rest.at(-1) ?? "";
    if (rev === "main^{commit}") return reply(0, oid(2));
    return idx(rev) >= 0 ? reply(0, bare(rev)) : reply(1);
  }
  if (cmd === "rev-list") {
    const [since, head = ""] = (rest.at(-1) ?? "").split("..");
    return reply(0, String(idx(head) - (since === undefined ? -1 : idx(since))));
  }
  return reply(idx(rest[1] ?? "") <= idx(rest[2] ?? "") ? 0 : 1);
}

/** A git that answers from HISTORY, records each call and throws on any command that writes. */
function scriptedGit(calls: string[][]): GitRunner {
  return async (req) => {
    const [cmd = "", ...rest] = req.args;
    calls.push([...req.args]);
    if (!READ_ONLY.has(cmd)) throw new Error(`git ${cmd} is not read only`);
    return answer(cmd, rest);
  };
}

type Kind = "waits" | "verdict" | "deployed" | "none";

function world(o: { kind: Kind; done: boolean }) {
  const repo = tempDir();
  mkdirSync(join(repo, ".devd"));
  writeFileSync(
    join(repo, ".devd", "config.json"),
    JSON.stringify({
      lint: ["l"],
      test: ["t"],
      test_report: "r.xml",
      default_branch: "main",
      release: { mode: "auto", staging_command: ["deploy"] },
    }),
  );
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ claude_model: "m", projects: { p: { repo } } }),
  );
  const clock = new FakeClock(1_000);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.appendDeployResultOnce({
    project: "p",
    commit: oid(1),
    attempt: 1,
    exit: 0,
    output: "o",
  });
  store.saveCardText({
    card_id: LinearId.parse("C-20"),
    connection: "c",
    title: "t",
    description: `## Acceptance criteria\n\n${"C1 | kind: unit | assert: works"}\n`,
    saved_at: 1,
  });
  store.finishLanding({
    card_id: CardId.parse("C-20"),
    commit: oid(2),
    repo,
    merge_time: 50,
    card_class: "1-3",
    connection: "c",
  });
  if (o.kind === "waits")
    store.appendEvent("verify.waits", { card: "C-20", commit: oid(2), surface: null, why: "w" });
  if (o.kind === "verdict")
    store.recordPmvVerdict(
      {
        card_id: CardId.parse("C-20"),
        commit_sha: oid(2),
        verdict: "PASS",
        criteria: JSON.stringify([{ n: 1, verdict: "PASS", evidence: "e" }]),
      },
      { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 },
    );
  if (o.kind === "deployed")
    store.appendDeployResultOnce({
      project: "p",
      commit: oid(2),
      attempt: 1,
      exit: 0,
      output: "o",
    });
  if (o.done) store.appendEvent("card.done", { card: "C-20" });
  const calls: string[][] = [];
  let out = "";
  const deps: CliDeps = {
    clock,
    env: childEnv(home, { DEVD_ROLE: "tl" }),
    cwd: "/nonexistent",
    out: (t) => {
      out += t;
    },
    err: () => {},
    which: () => null,
    tracker: () => {
      throw new Error("never");
    },
    reviewer: () => {
      throw new Error("never");
    },
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("never");
    },
    git: () => scriptedGit(calls),
    codeHost: () => {
      throw new Error("never");
    },
    readStdin: async () => "",
  };
  const kinds = ["deploy.launch", "deploy.not-due", "deploy.result", "release.started"];
  const stored = () => kinds.map((k) => store.eventsOfKind(k).length);
  const run = async (...extra: string[]) => {
    out = "";
    const code = await releaseCommand(["due", "--project", "p", "--json", ...extra], deps);
    return {
      code,
      json: z.record(z.string(), z.unknown()).parse(out === "" ? {} : JSON.parse(out)),
    };
  };
  return { run, stored, calls };
}

describe("devd release due with a Done card", () => {
  test("a Done card that waits on a verify.waits event makes the head due, as without Done", async () => {
    for (const done of [true, false]) {
      const w = world({ kind: "waits", done });
      const { code, json } = await w.run();
      expect(code).toBe(0);
      expect(json).toMatchObject({ due: true, reason: "card-waits", waiting: ["C-20"], count: 1 });
    }
  });

  test("a Done card with a verdict, a deploy or no need is listed with its reason and is not due", async () => {
    const cases: [Kind, string][] = [
      ["verdict", "verdict"],
      ["deployed", "deployed"],
      ["none", "no-post-deploy"],
    ];
    for (const [kind, reason] of cases) {
      const w = world({ kind, done: true });
      const { json } = await w.run();
      expect(json).toMatchObject({
        due: false,
        waiting: [],
        notWaiting: [{ card: "C-20", reason }],
      });
    }
  });
});
