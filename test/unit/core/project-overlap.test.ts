import { describe, expect, test } from "bun:test";
import { Config } from "../../../src/core/config.ts";
import { missingRepoKeys } from "../../../src/core/repositories.ts";

const conn = (workspace: string, team = "FRX"): Record<string, unknown> => ({
  kind: "linear",
  workspace,
  team,
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
});
const proj = (extra: Record<string, unknown> = {}) => ({
  repo: "/r",
  connection: "acmeco",
  teams: ["FRX", "AGX"],
  tracker_project: "Acmeco Social Q 1.1",
  ...extra,
});
const load = (projects: Record<string, unknown>, connections: Record<string, unknown> = {}) =>
  Config.safeParse({ connections: { acmeco: conn("acme-ai"), ...connections }, projects });
const refused = (r: ReturnType<typeof load>) => !r.success;

describe("overlapping projects at config load", () => {
  test("the incident pair is refused, naming both, the workspace, tracker project and team", () => {
    const r = load({ "project-two-demo": proj(), alpha: proj() });
    expect(r.success).toBe(false);
    const msg = r.error?.issues.map((i) => i.message).join("\n") ?? "";
    for (const part of ["project-two-demo", "alpha", "acme-ai", "Acmeco Social Q 1.1", "FRX"])
      expect(msg).toContain(part);
  });

  test("the ownership rule", () => {
    const owns = (teams: string[]) => ({ owns: { teams } });
    expect(refused(load({ a: proj(owns(["FRX"])), b: proj(owns(["AGX"])) }))).toBe(false);
    expect(refused(load({ a: proj(owns(["FRX"])), b: proj() }))).toBe(true);
    expect(refused(load({ a: proj(owns(["FRX"])), b: proj(owns(["FRX", "AGX"])) }))).toBe(true);
    expect(
      refused(
        load({ a: proj({ owns: { label: "alpha" } }), b: proj({ owns: { label: "image" } }) }),
      ),
    ).toBe(true);
    expect(refused(load({ a: proj({ owns: { label: "alpha" } }), b: proj(owns(["AGX"])) }))).toBe(
      true,
    );
    expect(
      refused(load({ a: proj({ teams: ["FRX", "AGX"] }), b: proj({ teams: ["AGX", "GEN"] }) })),
    ).toBe(true);
  });

  test("scope that does not overlap loads", () => {
    expect(refused(load({ a: proj(), b: proj({ tracker_project: "other" }) }))).toBe(false);
    expect(
      refused(load({ a: proj(), b: proj({ connection: "other" }) }, { other: conn("other-ws") })),
    ).toBe(false);
    expect(refused(load({ a: proj({ teams: ["FRX"] }), b: proj({ teams: ["AGX"] }) }))).toBe(false);
  });

  test("a shared card_project, or inherited teams, still overlap", () => {
    const two = { second: conn("acme-ai") };
    expect(
      refused(
        load(
          {
            a: proj(),
            b: proj({
              connection: "second",
              tracker_project: "x",
              card_project: "Acmeco Social Q 1.1",
            }),
          },
          two,
        ),
      ),
    ).toBe(true);
    expect(
      refused(
        load(
          { a: proj({ teams: undefined }), b: proj({ connection: "second", teams: undefined }) },
          two,
        ),
      ),
    ).toBe(true);
  });
});

describe("missingRepoKeys", () => {
  const config = (repos?: Record<string, { path: string }>) =>
    Config.parse({ projects: { alpha: { repo: "/v", ...(repos ? { repos } : {}) } } });
  const keys = config({ alpha: { path: "/v" }, "acmeco-main": { path: "/f" } });
  test("lists the keys the project lacks, in line order", () => {
    expect(missingRepoKeys(keys, "alpha", "Repo: image-acmeco")).toEqual(["image-acmeco"]);
    expect(missingRepoKeys(keys, "alpha", "Repo: alpha")).toEqual([]);
    expect(missingRepoKeys(keys, "alpha", "Repo: alpha\nRepo: image-acmeco")).toEqual([
      "image-acmeco",
    ]);
    expect(missingRepoKeys(keys, "alpha", "no repo line")).toEqual([]);
    expect(missingRepoKeys(config(), "alpha", "Repo: anything")).toEqual([]);
  });
});
