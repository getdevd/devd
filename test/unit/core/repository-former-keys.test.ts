import { describe, expect, test } from "bun:test";
import { Config } from "../../../src/core/config.ts";
import {
  landedVerifierRepoKeys,
  missingRepoKeys,
  selectRepository,
} from "../../../src/core/repositories.ts";

const projectWith = (repos: Record<string, unknown>) => ({ p: { repo: "/v", repos } });
const load = () => {
  const input = {
    projects: projectWith({
      alpha: { path: "/v" },
      "image-acmeco": { path: "/f", former_keys: ["acmeco-main"] },
    }),
  };
  expect(Config.safeParse(input).success).toBe(true);
  return Config.parse(input);
};

describe("former repository keys", () => {
  test("a former key selects the entry and reports the current key", () => {
    const config = load();
    const old = selectRepository(config, "p", "acmeco-main");
    const now = selectRepository(config, "p", "image-acmeco");
    expect(old).toEqual(now);
    expect(old.ok && old.value.key).toBe("image-acmeco");
  });

  test("an unknown name is still refused; bad schemas are refused", () => {
    const config = load();
    const r = selectRepository(config, "p", "nope");
    expect(!r.ok && r.error).toBe("no repository nope in project p");
    const twice = Config.safeParse({
      projects: projectWith({
        a: { path: "/a", former_keys: ["x"] },
        b: { path: "/b", former_keys: ["x"] },
      }),
    });
    expect(twice.success).toBe(false);
    const current = Config.safeParse({
      projects: projectWith({ a: { path: "/a" }, b: { path: "/b", former_keys: ["a"] } }),
    });
    expect(current.success).toBe(false);
  });

  test("landing records and card text with a former key resolve", () => {
    const config = load();
    const landing = { repo: "/f", repos: [{ repo_key: "acmeco-main", commit_sha: "abc" }] };
    const keys = landedVerifierRepoKeys(config, "p", landing);
    expect(keys.ok && keys.value).toEqual(["image-acmeco"]);
    expect(missingRepoKeys(config, "p", "Repo: acmeco-main")).toEqual([]);
  });
});
