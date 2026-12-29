/**
 * `devd resume --tool` and `--model`: an Engineer gets more tools or another model from that
 * resume on. The parse, the config checks and the caller check are spawn's; later resumes keep
 * the choice; a refused or failed resume stores none.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import type { RunRequest } from "../../../src/core/run.ts";
import type { Store } from "../../../src/core/store.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { C, D, world } from "../../helpers/launch-model.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";

// Each git child of a start has a 0.5 s deadline (set by the world helper).
setDefaultTimeout(130_000);

const MODELS = { tl: "model-b", engineer: { default: "model-r", feature: { small: C, large: D } } };
const TOOLS = { sessions: { engineer: { extra_tools: ["Artifact", "WebSearch"] } } };
const SECRET = "1".repeat(64);
const ENG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TL = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

async function gitWorld() {
  const repo = await GitRepo.create({ "README.md": "one\n" });
  return world(MODELS, repo.dir, gitRunner, new SupervisedClock(1_000_000), TOOLS);
}
type World = Awaited<ReturnType<typeof gitWorld>>;

/** A live session row of `role` with the hash of SECRET. */
function addCaller(w: World, id: string, role: "engineer" | "tl") {
  const row: Parameters<Store["insertSession"]>[0] = {
    session_id: id,
    name: role === "tl" ? "tl:P" : "eng:A-3",
    role,
    card_id: role === "engineer" ? "A-3" : null,
    project: "P",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: w.repo.dir,
    status: "running",
    started_at: 1_000,
    secret_hash: hashSessionSecret(SECRET),
  };
  w.withStore((s) => s.insertSession(row));
}

const as = (id: string) => ({ env: { DEVD_SESSION_ID: id, DEVD_SESSION_SECRET: SECRET } });

/** The values of the list flag `name`, up to the next flag. */
function listOf(argv: readonly string[], name: string): string[] {
  const rest = argv.slice(argv.indexOf(name) + 1);
  const end = rest.findIndex((a) => a.startsWith("--"));
  return end === -1 ? rest : rest.slice(0, end);
}

/** The launch parts a choice sets: the model, the tools and the denied tools. */
function parts(req: RunRequest | undefined) {
  const args = req?.args ?? [];
  const argv = args.slice(args.indexOf("claude") + 1);
  return {
    model: argv[argv.indexOf("--model") + 1],
    tools: listOf(argv, "--tools"),
    denied: listOf(argv, "--disallowedTools"),
  };
}

function engineerRow(w: World) {
  const row = w.withStore((s) => s.listSessions().find((r) => r.name === "eng:A-1") ?? null);
  if (row === null) throw new Error("no Engineer row");
  return row;
}

/** Spawns the Engineer of A-1 (with `flags`) as the owner, then stops it. */
async function spawnedAndGone(w: World, flags: readonly string[] = []) {
  const res = await w.cli(["spawn", "engineer", "--card", "A-1", ...flags]);
  expect(res.err).toBe("");
  expect(res.code).toBe(0);
  const row = engineerRow(w);
  stop(w, row.session_id);
  return row;
}

function stop(w: World, id: string) {
  w.unit.down = true;
  w.withStore((s) => s.recordSessionExit(id, null));
}

describe("resume --tool and --model", () => {
  test("add the tool and the model from this resume on, and later resumes keep them", async () => {
    const w = await gitWorld();
    const row = await spawnedAndGone(w);
    const spawned = parts(w.launches[0]);
    expect(spawned.tools).not.toContain("Artifact");
    expect(spawned.denied).toContain("Artifact");
    expect(spawned.model).toBe(C);

    const res = await w.cli(["resume", "eng:A-1", "--tool", "Artifact", "--model", D]);
    expect(res.err).toBe("");
    expect(res.code).toBe(0);
    expect(w.launches).toHaveLength(2);
    const chosen = parts(w.launches[1]);
    expect(chosen.tools).toContain("Artifact");
    expect(chosen.denied).not.toContain("Artifact");
    expect(chosen.model).toBe(D);
    expect(engineerRow(w)).toMatchObject({ extra_tools: ["Artifact"], launch_model: D });
    expect(w.withStore((s) => s.listSegments(row.session_id).at(-1)?.model)).toBe(D);

    stop(w, row.session_id);
    const plain = await w.cli(["resume", "eng:A-1"]);
    expect(plain.err).toBe("");
    expect(plain.code).toBe(0);
    expect(parts(w.launches[2])).toEqual(chosen);

    stop(w, row.session_id);
    const told = await w.cli(["tell", "eng:A-1", "go on"]);
    expect(told.code).toBe(0);
    const id = /queued (\d+)/.exec(told.out)?.[1] ?? "";
    expect((await w.cli(["tell-recover", id])).code).toBe(0);
    expect(w.launches).toHaveLength(4);
    expect(parts(w.launches[3])).toEqual(chosen);
  });

  test("tools are parsed as spawn parses them and added to the stored ones", async () => {
    const w = await gitWorld();
    await spawnedAndGone(w, ["--tool", "Artifact"]);
    const res = await w.cli([
      "resume",
      "eng:A-1",
      "--tool",
      "WebSearch,Artifact",
      "--tool",
      "WebSearch",
    ]);
    expect(res.err).toBe("");
    expect(res.code).toBe(0);
    expect(engineerRow(w).extra_tools).toEqual(["Artifact", "WebSearch"]);
    const tools = parts(w.launches[1]).tools;
    expect(tools).toContain("Artifact");
    expect(tools).toContain("WebSearch");

    stop(w, engineerRow(w).session_id);
    const model = await w.cli(["resume", "eng:A-1", "--model", D]);
    expect(model.code).toBe(0);
    expect(engineerRow(w)).toMatchObject({
      extra_tools: ["Artifact", "WebSearch"],
      launch_model: D,
    });
    expect(parts(w.launches[2]).tools).toEqual(tools);
  });

  test("a tool or a model the config does not allow exits 2 and changes nothing", async () => {
    const w = await gitWorld();
    await spawnedAndGone(w);
    const tool = await w.cli(["resume", "eng:A-1", "--tool", "Workflow"]);
    expect(tool.code).toBe(2);
    expect(tool.err).toContain("--tool Workflow is not in sessions.engineer.extra_tools");
    const model = await w.cli(["resume", "eng:A-1", "--model", "model-none"]);
    expect(model.code).toBe(2);
    expect(model.err).toContain("--model model-none is not a model in the config");
    expect(w.launches).toHaveLength(1);
    expect(engineerRow(w).extra_tools).toBeUndefined();
    expect(engineerRow(w).launch_model).toBe(C);
  });

  test("an Engineer may not choose; a live TL may", async () => {
    const w = await gitWorld();
    await spawnedAndGone(w);
    // Added after the spawn, whose unit check would end them: their units never started.
    addCaller(w, ENG, "engineer");
    addCaller(w, TL, "tl");
    const eng = await w.cli(["resume", "eng:A-1", "--tool", "Artifact"], "", as(ENG));
    expect(eng.code).toBe(2);
    expect(eng.err).toContain("--tool and --tier may be given by the owner, a TL or the EM only");
    expect(w.launches).toHaveLength(1);
    expect(engineerRow(w).extra_tools).toBeUndefined();

    const tl = await w.cli(["resume", "eng:A-1", "--tool", "Artifact"], "", as(TL));
    expect(tl.err).toBe("");
    expect(tl.code).toBe(0);
    expect(engineerRow(w).extra_tools).toEqual(["Artifact"]);
  });

  test("a TL row is refused as not an Engineer and stores nothing", async () => {
    const w = await gitWorld();
    await w.launch("resume", "tl");
    w.unit.down = true;
    w.withStore((s) => s.recordSessionExit("0b6c2a51-6d1e-4b8e-9a43-2f7c1d2e9f10", null));
    const before = w.launches.length;
    const res = await w.cli(["resume", "tl:P", "--tool", "Artifact"]);
    expect(res.code).toBe(1);
    expect(res.err).toContain("--tool and --model apply to an Engineer only");
    expect(w.launches).toHaveLength(before);
    const tl = w.withStore((s) => s.listSessions().find((r) => r.name === "tl:P"));
    expect(tl?.extra_tools).toBeUndefined();
  });
});

describe("a worker resume with a choice", () => {
  const ID = "0b6c2a51-6d1e-4b8e-9a43-2f7c1d2e9f10";
  const body = (over: Record<string, unknown>) =>
    JSON.stringify({ session_id: ID, message: "go", ...over });

  test("is refused from a session or outside sshd, and launches with the choice from HQ", async () => {
    const w = await gitWorld();
    addCaller(w, ENG, "engineer");
    await w.launch("worker-resume", "engineer-1-3");
    expect(w.launches).toHaveLength(1);
    w.unit.down = true;
    w.withStore((s) => s.recordSessionExit(ID, null));
    for (const over of [{ extra_tools: ["Artifact"] }, { model: D }]) {
      for (const how of [{ ...as(ENG), underSshd: () => true }, { underSshd: () => false }]) {
        const res = await w.cli(["worker", "resume"], body(over), how);
        expect(res.code).not.toBe(0);
        expect(res.out + res.err).toContain("extra tools or a model come from HQ only");
        expect(w.launches).toHaveLength(1);
        const row = w.withStore((s) => s.getSession(ID));
        expect(row?.extra_tools).toBeUndefined();
        expect(row?.launch_model).toBeUndefined();
      }
    }
    const res = await w.cli(["worker", "resume"], body({ extra_tools: ["Artifact"], model: D }), {
      underSshd: () => true,
    });
    expect(res.code).toBe(0);
    expect(w.withStore((s) => s.getSession(ID))).toMatchObject({
      extra_tools: ["Artifact"],
      launch_model: D,
    });
    expect(parts(w.launches[1]).model).toBe(D);
    expect(parts(w.launches[1]).tools).toContain("Artifact");
  });
});
