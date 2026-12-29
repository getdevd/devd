/** The repo setting of a project has one absolute form; a relative one is a config error. */
import { expect, test } from "bun:test";
import { homedir } from "node:os";
import { validateConfig } from "../../../src/core/config.ts";
import { projectNamesRepo, repositoryKeyForPath } from "../../../src/core/repositories.ts";

const home = homedir();
const conn = {
  one: {
    kind: "linear",
    workspace: "personal",
    team: "MOX",
    api_key_env: "LINEAR_API_KEY",
    states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
  },
};
const project = (repo: string, path: string) => ({
  connections: conn,
  projects: { x: { repo, connection: "one", repos: { x: { path } } } },
});

test("a project whose key repeats its name loads with `~/x/` and an absolute repo, and matches both forms", () => {
  const loaded = validateConfig("c.json", project(`${home}/x`, "~/x/"));
  expect(loaded.ok).toBe(true);
  if (!loaded.ok) return;
  expect(repositoryKeyForPath(loaded.value, "x", `${home}/x`)).toBe("x");
  expect(projectNamesRepo(loaded.value, "x", "~/x")).toBe(true);
});

test("a relative repo is a config error", () => {
  const loaded = validateConfig("c.json", {
    connections: conn,
    projects: { x: { repo: ".", connection: "one" } },
  });
  expect(loaded.ok).toBe(false);
  expect(JSON.stringify(loaded)).toContain("expected an absolute or ~/ path");
});
