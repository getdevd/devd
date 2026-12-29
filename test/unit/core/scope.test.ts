import { describe, expect, test } from "bun:test";
import { Config, type Owns } from "../../../src/core/config.ts";
import { inScope, type ScopeItem, scopeMatch } from "../../../src/core/scope.ts";

const item = (id: string, extra: Partial<ScopeItem> = {}): ScopeItem => ({
  id,
  project: null,
  milestone: null,
  labels: [],
  ...extra,
});

describe("inScope, each key alone", () => {
  test("teams: the id prefix", () => {
    const owns: Owns = { teams: ["AGX"] };
    expect(inScope(owns, item("AGX-5"))).toBe(true);
    expect(inScope(owns, item("MOX-5"))).toBe(false);
  });
  test("projects: the name or the id", () => {
    const owns: Owns = { projects: ["demo 1.5"] };
    expect(inScope(owns, item("MOX-1", { project: "demo 1.5" }))).toBe(true);
    expect(inScope(owns, item("MOX-1", { project: "other" }))).toBe(false);
    expect(inScope({ projects: "p-1" }, item("MOX-1", { project: "x", projectId: "p-1" }))).toBe(
      true,
    );
  });
  test("milestones", () => {
    const owns: Owns = { milestones: ["M6.5"] };
    expect(inScope(owns, item("MOX-1", { milestone: "M6.5" }))).toBe(true);
    expect(inScope(owns, item("MOX-1", { milestone: "M7" }))).toBe(false);
    expect(inScope(owns, item("MOX-1"))).toBe(false);
  });
  test("label, whatever the case", () => {
    const owns: Owns = { label: "agent" };
    expect(inScope(owns, item("MOX-1", { labels: ["Agent"] }))).toBe(true);
    expect(inScope(owns, item("MOX-1", { labels: ["bug"] }))).toBe(false);
  });
  test("a value as a string and as a one-item list give the same answer", () => {
    const cases: [Owns, Owns, ScopeItem][] = [
      [{ teams: "AGX" }, { teams: ["AGX"] }, item("AGX-1")],
      [{ projects: "p" }, { projects: ["p"] }, item("MOX-1", { project: "p" })],
      [{ milestones: "m" }, { milestones: ["m"] }, item("MOX-1", { milestone: "m" })],
      [{ label: "l" }, { label: ["l"] }, item("MOX-1", { labels: ["l"] })],
    ];
    for (const [one, list, it] of cases) {
      expect(inScope(one, it)).toBe(true);
      expect(inScope(list, it)).toBe(true);
      expect(inScope(one, item("ZZZ-1"))).toBe(false);
      expect(inScope(list, item("ZZZ-1"))).toBe(false);
    }
  });
});

describe("inScope is a union", () => {
  const owns: Owns = {
    teams: ["AGX"],
    projects: ["demo 1.5"],
    milestones: ["M6.5"],
    label: "agent",
  };
  test("an item that matches any one entry is in scope", () => {
    expect(inScope(owns, item("MOX-1", { project: "demo 1.5" }))).toBe(true);
    expect(inScope(owns, item("MOX-1", { milestone: "M6.5" }))).toBe(true);
    expect(inScope(owns, item("AGX-1"))).toBe(true);
    expect(inScope(owns, item("MOX-1", { labels: ["agent"] }))).toBe(true);
  });
  test("an item that matches none is out", () => {
    expect(inScope(owns, item("MOX-1", { project: "p", milestone: "m", labels: ["x"] }))).toBe(
      false,
    );
  });
  test("two values of one key work as any-of", () => {
    const two: Owns = { teams: ["AGX", "SBY"] };
    expect(inScope(two, item("SBY-1"))).toBe(true);
    expect(inScope(two, item("AGX-1"))).toBe(true);
    expect(inScope(two, item("MOX-1"))).toBe(false);
  });
  test("the match names the entry", () => {
    expect(scopeMatch(owns, item("AGX-1"))).toEqual({ key: "teams", value: "AGX" });
    expect(scopeMatch(owns, item("MOX-1"))).toBeNull();
  });
});

describe("owns unset and the config schema", () => {
  test("owns unset is false for every item", () => {
    expect(inScope(undefined, item("AGX-1", { project: "p", labels: ["agent"] }))).toBe(false);
  });
  const load = (owns: unknown) =>
    Config.safeParse({
      connections: {
        c: {
          kind: "linear",
          workspace: "w",
          team: "AGX",
          api_key_env: "K",
          states: { ready: "Todo", in_progress: "P", in_review: "R", done: "Done" },
        },
      },
      projects: { p: { repo: "/r", connection: "c", owns } },
    });
  test("owns.label only and owns.teams only load, with the same meaning as before", () => {
    const label = load({ label: "alpha" });
    const teams = load({ teams: ["AGX"] });
    expect(label.success && label.data.projects?.p?.owns).toEqual({ label: "alpha" });
    expect(teams.success && teams.data.projects?.p?.owns).toEqual({ teams: ["AGX"] });
    expect(inScope({ label: "alpha" }, item("MOX-1", { labels: ["alpha"] }))).toBe(true);
    expect(inScope({ teams: ["AGX"] }, item("AGX-2"))).toBe(true);
  });
  test("an empty owns, an empty list, an empty string and an unknown key fail to load", () => {
    for (const owns of [{}, { teams: [] }, { label: "" }, { teams: [""] }, { team: "AGX" }])
      expect(load(owns).success).toBe(false);
  });
});
