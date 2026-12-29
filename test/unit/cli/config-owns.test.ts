/** `devd config owns`: show, add, remove and check, and who may change the scope. */
import { describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { err, type Result } from "../../../src/core/result.ts";
import { type SessionRole, Store } from "../../../src/core/store.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import type { TrackerError, TrackerState } from "../../../src/trackers/tracker.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { homeWith, run } from "../../helpers/hq-world.ts";
import { strictScope } from "../../helpers/scope.ts";
import { tempDir } from "../../helpers/tmp.ts";

const clock = new FakeClock(1_700_000_000_000);
const STATES = [
  { id: "s-back", name: "Backlog", type: "backlog" },
  { id: "s-todo", name: "Todo", type: "unstarted" },
  { id: "s-done", name: "Done", type: "completed" },
];

/** A tracker that has the team AGX, the project "demo 1.5" and the milestone M6.5. */
class Linear extends FakeTracker {
  override states(team?: string): Promise<Result<TrackerState[], TrackerError>> {
    if (team !== undefined && team !== "AGX" && team !== "MOX")
      return Promise.resolve(err({ kind: "request-failed", detail: `no team with key ${team}` }));
    return super.states();
  }
}

function tracker() {
  const t = new Linear(STATES);
  t.projectList = [
    { id: "p-1", name: "demo 1.5", url: "u" },
    { id: "p-2", name: "Acmeco 1.5", url: "u" },
  ];
  t.projectMilestones.set("p-1", [{ id: "m-1", name: "M6.5", sortOrder: 1 }]);
  t.put("AGX-1", "Todo", "agent", "", { project: "demo 1.5", projectId: "p-1" });
  t.put("MOX-1", "Todo", "human", "", { project: "Acmeco 1.5", projectId: "p-2" });
  return t;
}

const SESSIONS: Record<
  "em" | "tl" | "eng" | "ver" | "cos",
  { id: string; role: SessionRole; name: string }
> = {
  em: { id: "11111111-1111-4111-8111-111111111111", role: "em", name: "em" },
  tl: { id: "22222222-2222-4222-8222-222222222222", role: "tl", name: "tl:devd" },
  eng: { id: "33333333-3333-4333-8333-333333333333", role: "engineer", name: "eng:A-1" },
  ver: { id: "44444444-4444-4444-8444-444444444444", role: "engineer", name: "ver:A-1" },
  // The chief of staff is the EM session while the operator is on.
  cos: { id: "55555555-5555-4555-8555-555555555555", role: "em", name: "chief" },
};

function world(config: object = {}) {
  const home = homeWith({
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "AGX",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
    projects: { devd: { repo: tempDir(), connection: "c" } },
    ...config,
  });
  const dir = join(home, ".devd");
  mkdirSync(join(dir, "locks"));
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  for (const s of Object.values(SESSIONS)) {
    opened.value.insertSession({
      session_id: s.id,
      name: s.name,
      role: s.role,
      card_id: null,
      project: null,
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/w",
      status: "running",
      started_at: 1,
    });
    opened.value.setSessionSecretHash(s.id, hashSessionSecret("secret"));
  }
  opened.value.close();
  return { home, dir, file: join(dir, "config.json"), fake: tracker() };
}
type World = ReturnType<typeof world>;

const as = (who: keyof typeof SESSIONS, role?: string) => ({
  DEVD_ROLE: role ?? SESSIONS[who].role,
  DEVD_SESSION_ID: SESSIONS[who].id,
  DEVD_SESSION_SECRET: "secret",
  K: "key",
});
const OWNER = { K: "key" };

const owns = (w: World, args: string[], env: Record<string, string> = OWNER) =>
  run(["config", "owns", ...args], {
    home: w.home,
    clock,
    env,
    tracker: fakeFactory({ c: w.fake }).factory,
  });
const ownsOf = (w: World) =>
  loadConfig(w.file).ok && JSON.parse(readFileSync(w.file, "utf8")).projects.devd.owns;
const backups = (w: World) => readdirSync(w.dir).filter((f) => f.startsWith("config.json.bak-"));

describe("add, show and remove", () => {
  test("add writes the entries, show prints them and a backup exists", async () => {
    const w = world();
    expect((await owns(w, ["add", "--project", "devd", "teams", "AGX"])).code).toBe(0);
    expect((await owns(w, ["add", "--project", "devd", "projects", "demo 1.5"])).code).toBe(0);
    expect(ownsOf(w)).toEqual({ teams: "AGX", projects: "demo 1.5" });
    const shown = await owns(w, ["show", "--project", "devd"]);
    expect(shown.out).toContain("teams AGX");
    expect(shown.out).toContain("projects demo 1.5");
    expect(backups(w).length).toBeGreaterThan(0);
    expect((await owns(w, ["remove", "--project", "devd", "teams", "AGX"])).code).toBe(0);
    const left = await owns(w, ["show", "--project", "devd"]);
    expect(left.out).toContain("projects demo 1.5");
    expect(left.out).not.toContain("teams");
  });

  test("a project, milestone or team the tracker lacks is refused with the names it has", async () => {
    const w = world();
    const before = readFileSync(w.file, "utf8");
    const project = await owns(w, ["add", "--project", "devd", "projects", "nope"]);
    expect(project.code).not.toBe(0);
    expect(project.err).toContain("demo 1.5");
    expect(project.err).toContain("Acmeco 1.5");
    const milestone = await owns(w, ["add", "--project", "devd", "milestones", "M9"]);
    expect(milestone.code).not.toBe(0);
    expect(milestone.err).toContain("M6.5");
    const team = await owns(w, ["add", "--project", "devd", "teams", "ZZZ"]);
    expect(team.code).not.toBe(0);
    expect(team.err).toContain("AGX");
    expect(readFileSync(w.file, "utf8")).toBe(before);
    expect((await owns(w, ["add", "--project", "devd", "milestones", "M6.5"])).code).toBe(0);
  });

  test("config set owns asks the tracker about each entry, and the file stays when one is missing", async () => {
    const w = world();
    const before = readFileSync(w.file, "utf8");
    const via = (json: string) =>
      run(["config", "set", "--project", "devd", "owns", json], {
        home: w.home,
        clock,
        env: OWNER,
        tracker: fakeFactory({ c: w.fake }).factory,
      });
    const bad = await via('{"teams":["AGX","ZZZ"]}');
    expect(bad.code).not.toBe(0);
    expect(bad.err).toContain("ZZZ");
    expect(readFileSync(w.file, "utf8")).toBe(before);
    expect((await via('{"teams":["AGX"],"projects":["demo 1.5"]}')).code).toBe(0);
  });

  test("config set owns checks a milestone against the projects of the new setting", async () => {
    const w = world({
      projects: { devd: { repo: tempDir(), connection: "c", owns: { projects: ["Acmeco 1.5"] } } },
    });
    const set = await run(
      [
        "config",
        "set",
        "--project",
        "devd",
        "owns",
        '{"projects":["demo 1.5"],"milestones":["M6.5"]}',
      ],
      { home: w.home, clock, env: OWNER, tracker: fakeFactory({ c: w.fake }).factory },
    );
    expect(set.code).toBe(0);
    expect(ownsOf(w)).toEqual({ projects: ["demo 1.5"], milestones: ["M6.5"] });
  });

  test("two changes at once both stay: each reads the config under the lock", async () => {
    const w = world();
    const [one, two] = await Promise.all([
      owns(w, ["add", "--project", "devd", "teams", "AGX"]),
      owns(w, ["add", "--project", "devd", "projects", "demo 1.5"]),
    ]);
    expect([one.code, two.code]).toEqual([0, 0]);
    expect(ownsOf(w)).toEqual({ teams: "AGX", projects: "demo 1.5" });
  });

  test("the last entry cannot be removed", async () => {
    const w = world({
      projects: { devd: { repo: tempDir(), connection: "c", owns: { teams: ["AGX"] } } },
    });
    const r = await owns(w, ["remove", "--project", "devd", "teams", "AGX"]);
    expect(r.code).not.toBe(0);
    expect(ownsOf(w)).toEqual({ teams: ["AGX"] });
  });

  test("the next pass reads the new scope with no restart", async () => {
    const w = world();
    const readerSees = () => {
      const config = loadConfig(w.file);
      if (!config.ok) throw new Error("config");
      const store = Store.openIn(join(w.dir), config.value, clock);
      if (!store.ok) throw new Error("store");
      strictScope(store.value);
      try {
        return store.value.scopeAllows("c", {
          id: "AGX-1",
          project: null,
          milestone: null,
          labels: [],
        });
      } finally {
        store.value.close();
      }
    };
    expect(readerSees()).toBe(false);
    expect((await owns(w, ["add", "--project", "devd", "teams", "AGX"])).code).toBe(0);
    expect(readerSees()).toBe(true);
    expect((await owns(w, ["add", "--project", "devd", "teams", "MOX"])).code).toBe(0);
    expect((await owns(w, ["remove", "--project", "devd", "teams", "AGX"])).code).toBe(0);
    expect(readerSees()).toBe(false);
  });
});

describe("who may change it", () => {
  const refused: (keyof typeof SESSIONS)[] = ["eng", "ver", "tl", "cos"];
  for (const who of refused) {
    test(`${who} is refused, the file stays and the message names the EM`, async () => {
      const w = world({ operator: { enabled: true }, chief_of_staff: { alone: false } });
      const before = readFileSync(w.file, "utf8");
      const r = await owns(w, ["add", "--project", "devd", "teams", "AGX"], as(who));
      expect(r.code).not.toBe(0);
      expect(r.err).toContain("EM");
      const viaSet = await run(
        ["config", "set", "--project", "devd", "owns", '{"teams":["AGX"]}'],
        { home: w.home, clock, env: as(who), tracker: fakeFactory({ c: w.fake }).factory },
      );
      expect(viaSet.code).not.toBe(0);
      expect(viaSet.err).toContain("EM");
      expect(readFileSync(w.file, "utf8")).toBe(before);
    });
  }

  test("DEVD_ROLE says em but the stored role is another: refused", async () => {
    const w = world();
    const before = readFileSync(w.file, "utf8");
    const r = await owns(w, ["add", "--project", "devd", "teams", "AGX"], as("tl", "em"));
    expect(r.code).not.toBe(0);
    expect(readFileSync(w.file, "utf8")).toBe(before);
  });

  test("an EM session and a terminal with no session may change it", async () => {
    const w = world();
    expect((await owns(w, ["add", "--project", "devd", "teams", "AGX"], as("em"))).code).toBe(0);
    expect((await owns(w, ["add", "--project", "devd", "teams", "MOX"], OWNER)).code).toBe(0);
    expect(ownsOf(w)).toEqual({ teams: ["AGX", "MOX"] });
    const set = await run(["config", "set", "--project", "devd", "owns", '{"teams":["AGX"]}'], {
      home: w.home,
      clock,
      env: as("em"),
      tracker: fakeFactory({ c: w.fake }).factory,
    });
    expect(set.code).toBe(0);
    expect(ownsOf(w)).toEqual({ teams: ["AGX"] });
  });
});

describe("owns check", () => {
  test("prints in with the entry and out, exits 0 and sends no write", async () => {
    const w = world({
      projects: { devd: { repo: tempDir(), connection: "c", owns: { teams: ["AGX"] } } },
    });
    const r = await owns(w, ["check", "--project", "devd", "AGX-1", "MOX-1"]);
    expect(r.code).toBe(0);
    const lines = r.out.trim().split("\n");
    expect(lines[0]).toBe("AGX-1 in teams AGX");
    expect(lines[1]).toBe("MOX-1 out");
    const writes = w.fake.calls.filter((c) => !["card", "states", "projects"].includes(c.op));
    expect(writes).toEqual([]);
  });

  test("an item it cannot read exits 1", async () => {
    const w = world({
      projects: { devd: { repo: tempDir(), connection: "c", owns: { teams: ["AGX"] } } },
    });
    const r = await owns(w, ["check", "--project", "devd", "AGX-99"]);
    expect(r.code).toBe(1);
  });
});
