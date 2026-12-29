/**
 * Extra tools and a chosen model on an Engineer start: who may choose them, and that the
 * choice reaches the launch, the stored row, the segment, the manifest and both resumes.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RunRequest } from "../../../src/core/run.ts";
import type { Store } from "../../../src/core/store.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { A, C, D, world } from "../../helpers/launch-model.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";

// Each git child of a start has a 0.5 s deadline (set by the world helper).
setDefaultTimeout(130_000);

const MODELS = { tl: "model-b", engineer: { default: "model-r", feature: { small: C, large: D } } };
const TOOLS = { sessions: { engineer: { extra_tools: ["Artifact"] } } };
const SECRET = "1".repeat(64);
const ENG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TL = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const OLD_TL = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const EM = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const ATTEMPT = "11111111-1111-4111-8111-111111111111";

async function gitWorld() {
  const repo = await GitRepo.create({ "README.md": "one\n" });
  return world(MODELS, repo.dir, gitRunner, new SupervisedClock(1_000_000), TOOLS);
}
type World = Awaited<ReturnType<typeof gitWorld>>;

/** A session row of `role` with the hash of SECRET. */
function addCaller(w: World, id: string, role: "engineer" | "tl" | "em", gone = false) {
  const row: Parameters<Store["insertSession"]>[0] = {
    session_id: id,
    name: role === "em" ? "em" : role === "tl" ? "tl:P" : "eng:A-3",
    role,
    card_id: role === "engineer" ? "A-3" : null,
    project: role === "em" ? null : "P",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: w.repo.dir,
    status: gone ? "gone" : "running",
    started_at: 1_000,
    secret_hash: hashSessionSecret(SECRET),
  };
  w.withStore((s) => s.insertSession(row));
}

const as = (id: string, secret?: string) => ({
  env: { DEVD_SESSION_ID: id, ...(secret === undefined ? {} : { DEVD_SESSION_SECRET: secret }) },
});

/** The claude argv of one systemd-run request. */
function argvOf(req: RunRequest | undefined): string[] {
  const args = req?.args ?? [];
  return args.slice(args.indexOf("claude") + 1);
}

/** The values of the list flag `name`, up to the next flag. */
function listOf(argv: readonly string[], name: string): string[] {
  const rest = argv.slice(argv.indexOf(name) + 1);
  const end = rest.findIndex((a) => a.startsWith("--"));
  return end === -1 ? rest : rest.slice(0, end);
}

/** The launch parts that the choice sets: the model, the tools and the denied tools. */
function parts(req: RunRequest | undefined) {
  const argv = argvOf(req);
  return {
    model: argv[argv.indexOf("--model") + 1],
    tools: listOf(argv, "--tools"),
    denied: listOf(argv, "--disallowedTools"),
  };
}

const SPAWN = ["spawn", "engineer", "--card", "A-1", "--tool", "Artifact"];

function engineerRow(w: World) {
  return w.withStore((s) => s.listSessions().find((r) => r.name === "eng:A-1") ?? null);
}

describe("who may choose tools or a model", () => {
  test("an Engineer, a TL without the right secret and an ended TL are refused before any start", async () => {
    const w = await gitWorld();
    addCaller(w, ENG, "engineer");
    addCaller(w, TL, "tl");
    addCaller(w, OLD_TL, "tl", true);
    for (const caller of [as(ENG, SECRET), as(TL), as(TL, "2".repeat(64)), as(OLD_TL, SECRET)]) {
      const res = await w.cli(SPAWN, "", caller);
      expect(res.code).toBe(2);
      expect(res.err).toContain("devd spawn: ");
      expect(engineerRow(w)).toBeNull();
      expect(w.withStore((s) => s.listWorktrees())).toEqual([]);
      expect(w.launches).toHaveLength(0);
    }
    const eng = await w.cli(SPAWN, "", as(ENG, SECRET));
    expect(eng.err).toContain("--tool and --tier may be given by the owner, a TL or the EM only");
  });

  test("a live EM starts it", async () => {
    const w = await gitWorld();
    addCaller(w, EM, "em");
    const res = await w.cli(SPAWN, "", as(EM, SECRET));
    expect(res.err).toBe("");
    expect(res.code).toBe(0);
    expect(engineerRow(w)?.extra_tools).toEqual(["Artifact"]);
    expect(parts(w.launches[0]).tools).toContain("Artifact");
  });
});

describe("a worker start with a choice", () => {
  const request = (over: Record<string, unknown>) =>
    JSON.stringify({
      attempt: ATTEMPT,
      card: "A-1",
      project: "P",
      repo_path: "",
      brief: "go",
      card_text: { connection: "one", title: "t", description: "d" },
      ...over,
    });

  test("is refused from a session or outside sshd, and starts under sshd from HQ", async () => {
    const w = await gitWorld();
    addCaller(w, ENG, "engineer");
    const body = (over: Record<string, unknown>) => request({ repo_path: w.repo.dir, ...over });
    for (const over of [{ extra_tools: ["Artifact"] }, { model: D }]) {
      for (const how of [
        { ...as(ENG, SECRET), underSshd: () => true },
        { underSshd: () => false },
      ]) {
        const res = await w.cli(["worker", "start"], body(over), how);
        expect(res.code).not.toBe(0);
        expect(res.out + res.err).toContain("extra tools or a model come from HQ only");
        expect(w.withStore((s) => s.getSession(ATTEMPT))).toBeNull();
        expect(w.withStore((s) => s.listWorktrees())).toEqual([]);
        expect(w.launches).toHaveLength(0);
      }
    }
    const res = await w.cli(["worker", "start"], body({ extra_tools: ["Artifact"], model: D }), {
      underSshd: () => true,
    });
    expect(res.code).toBe(0);
    expect(w.withStore((s) => s.getSession(ATTEMPT))).toMatchObject({
      extra_tools: ["Artifact"],
      launch_model: D,
    });
    expect(parts(w.launches[0])).toMatchObject({ model: D });
    expect(parts(w.launches[0]).tools).toContain("Artifact");
  });

  test("with neither field starts as before, from a session too", async () => {
    const w = await gitWorld();
    const res = await w.cli(["worker", "start"], request({ repo_path: w.repo.dir }), {
      underSshd: () => false,
    });
    expect(res.code).toBe(0);
    const row = w.withStore((s) => s.getSession(ATTEMPT));
    expect(row?.extra_tools).toBeUndefined();
    expect(row?.launch_model).toBeUndefined();
    expect(parts(w.launches[0]).model).toBe(C);
    expect(parts(w.launches[0]).denied).toContain("Artifact");
  });
});

describe("a chosen tool outlives the config and a model it no longer names falls back", () => {
  test("the start, a resume and an automatic resume run the chosen model and tools", async () => {
    const w = await gitWorld();
    const res = await w.cli([...SPAWN, "--model", D]);
    expect(res.err).toBe("");
    expect(res.code).toBe(0);
    const row = engineerRow(w);
    if (row === null) throw new Error("no Engineer row");
    expect(row).toMatchObject({ extra_tools: ["Artifact"], launch_model: D });
    const first = parts(w.launches[0]);
    expect(first.model).toBe(D);
    expect(first.tools).toContain("Artifact");
    expect(first.denied).not.toContain("Artifact");
    expect(w.withStore((s) => s.listSegments(row.session_id).at(-1)?.model)).toBe(D);
    expect(w.withStore((s) => s.runManifestsOf("A-1").map((m) => m.model))).toEqual([D]);

    // The owner drops the tool and the model from the config. The tool stays on the row; the
    // model, no longer named by the config, falls back to models.engineer.default.
    const kept = { ...first, model: "model-r" };
    writeFileSync(
      join(w.home, ".devd", "config.json"),
      JSON.stringify({
        claude_model: A,
        connections: {
          one: {
            kind: "linear",
            workspace: "w",
            team: "A",
            api_key_env: "KEY",
            states: {
              ready: "Todo",
              in_progress: "In Progress",
              in_review: "In Review",
              done: "Done",
            },
          },
        },
        projects: { P: { repo: w.repo.dir, connection: "one" } },
        models: { engineer: { default: "model-r", feature: { small: C } } },
      }),
    );
    const stop = () => {
      w.unit.down = true;
      w.withStore((s) => s.recordSessionExit(row.session_id, null));
    };
    stop();
    const resumed = await w.cli(["resume", row.session_id]);
    expect(resumed.err).toBe("");
    expect(resumed.code).toBe(0);
    expect(w.launches).toHaveLength(2);
    expect(parts(w.launches[1])).toEqual(kept);
    expect(w.withStore((s) => s.listSegments(row.session_id).at(-1)?.model)).toBe("model-r");

    stop();
    const told = await w.cli(["tell", "eng:A-1", "go on"]);
    expect(told.code).toBe(0);
    // `tell` stores the message and hands the delivery to `tell-recover`, run here in process.
    const id = /queued (\d+)/.exec(told.out)?.[1] ?? "";
    expect((await w.cli(["tell-recover", id])).code).toBe(0);
    expect(w.launches).toHaveLength(3);
    expect(parts(w.launches[2])).toEqual(kept);
    const segments = w.withStore((s) => s.listSegments(row.session_id));
    expect(segments).toHaveLength(3);
    expect(segments.at(-1)?.model).toBe("model-r");
  });
});
