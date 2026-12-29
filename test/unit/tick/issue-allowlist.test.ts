/** A project's issue allowlist keeps the tick, a spawn and a resume to the listed cards. */
import { describe, expect, test } from "bun:test";
import { ok } from "../../../src/core/result.ts";
import { admit } from "../../../src/sessions/admit.ts";
import { fillSlots } from "../../../src/tick/finish.ts";
import { wakeReadyLow } from "../../../src/tick/tl-wake.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { M1, world } from "../../helpers/tl-wake-world.ts";

const config = (list?: string[]) => ({
  projects: {
    a: { repo: "/r", ...(list === undefined ? {} : { issue_allowlist: list }) },
    b: { repo: "/r", issue_allowlist: ["B-1"] },
  },
});

async function listed(c: ReturnType<typeof config>, project: string, card: string) {
  const mod = await import("../../../src/core/issue-allowlist.ts").catch(() => null);
  expect(mod?.issueListed).toBeDefined();
  return mod?.issueListed(c, project, card);
}

describe("the exact-id check", () => {
  test("an absent list admits every card and an empty list admits none", async () => {
    expect(await listed(config(), "a", "A-2")).toBe(true);
    expect(await listed(config([]), "a", "A-1")).toBe(false);
    expect(await listed(config(["A-1"]), "a", "A-1")).toBe(true);
    expect(await listed(config(["A-1"]), "a", "A-10")).toBe(false);
  });

  test("a card listed for one project is not listed through another", async () => {
    expect(await listed(config(["A-1"]), "b", "A-1")).toBe(false);
    expect(await listed(config(["A-1"]), "b", "B-1")).toBe(true);
  });

  test("an owner override passes a listed card and still refuses an unlisted one", () => {
    const w = world();
    const row = (card: string): { role: "engineer"; card_id: string; project: string } => ({
      role: "engineer",
      card_id: card,
      project: "a",
    });
    const deps = { config: config(["A-1"]), store: w.store };
    const override = { actor: "owner", reason: "x" };
    expect(admit("spawn", row("A-2"), deps, override) ?? "").toContain("allowlist");
    expect(admit("resume", row("A-2"), deps, override) ?? "").toContain("allowlist");
    expect(admit("resume", row("A-2"), deps) ?? "").toContain("allowlist");
    expect(admit("spawn", row("A-1"), deps, override)).toBeNull();
    expect(admit("resume", row("A-1"), deps, override)).toBeNull();
  });
});

describe("the tick", () => {
  const ready = (w: ReturnType<typeof world>) => {
    for (const id of ["A-1", "A-2"]) w.fake.put(id, "Backlog");
  };

  test("the lead suggestion names only listed cards", async () => {
    const w = world();
    ready(w);
    w.config.projects = { p: { ...w.config.projects?.p, repo: "/r", issue_allowlist: ["A-2"] } };
    await wakeReadyLow(w.ctx, "p");
    const text = w.told[0]?.text ?? "";
    expect(text).toContain("A-2");
    expect(text).not.toContain("A-1");
  });

  test("an empty list suggests nothing and an absent list suggests both", async () => {
    const empty = world();
    ready(empty);
    empty.config.projects = { p: { repo: "/r", connection: "c", issue_allowlist: [] } };
    await wakeReadyLow(empty.ctx, "p");
    expect(empty.told.join("")).not.toMatch(/A-[12]\b/);
    const absent = world();
    ready(absent);
    // The batch holds at most as many cards as the slots: give the worker room for both.
    const worker = absent.config.machines?.w1;
    if (worker !== undefined) worker.slots = 2;
    await wakeReadyLow(absent.ctx, "p");
    expect(absent.told[0]?.text).toMatch(/A-1[\s\S]*A-2|A-2[\s\S]*A-1/);
  });

  test("automatic start launches a listed card and never an unlisted one", async () => {
    const w = world();
    const launched: string[] = [];
    w.store.recordSessionExit("tl-p-1", null);
    w.store.insertSession({
      session_id: "tl-p-live",
      name: "tl:p",
      role: "tl",
      card_id: null,
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/r",
      status: "running",
      started_at: w.clock.now(),
      secret_hash: "a".repeat(64),
    });
    const runner = new StubRunner();
    runner.probeLive = async () => ok(true);
    const ctx = {
      ...w.ctx,
      life: { clock: w.clock, runner },
      boxCounts: new Map([["w1", { n: 0, cap: 4 }]]),
      config: {
        ...w.config,
        tick: { auto_spawn: true },
        projects: { p: { repo: "/r", connection: "c", issue_allowlist: ["A-2"] } },
      },
      seams: {
        spawn: async (argv: readonly string[]) => {
          launched.push(argv.join(" "));
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
    };
    for (const id of ["A-1", "A-2"]) w.fake.put(id, "Todo", id, "", M1);
    await fillSlots(ctx, "p");
    expect(launched.join("\n")).not.toContain("A-1");
    expect(launched.join("\n")).toContain("A-2");
  });
});

test("config: the list holds exact issue ids; an empty list is valid", async () => {
  const { Config } = await import("../../../src/core/config.ts");
  const parse = (list: unknown) =>
    Config.safeParse({ projects: { p: { repo: "/r", issue_allowlist: list } } }).success;
  expect(parse(["A-1", "MOX-2898"])).toBe(true);
  expect(parse([])).toBe(true);
  expect(parse(["a-1"])).toBe(false);
  expect(parse(["A-*"])).toBe(false);
});
