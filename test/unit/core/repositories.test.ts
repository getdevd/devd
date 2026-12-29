import { expect, test } from "bun:test";
import { Config } from "../../../src/core/config.ts";
import {
  type CardRepoSources,
  projectRepositories,
  repoLines,
  resolveCardRepos,
  selectRepository,
} from "../../../src/core/repositories.ts";

const config = {
  connections: {
    one: {
      kind: "linear",
      workspace: "personal",
      team: "MOX",
      api_key_env: "LINEAR_API_KEY",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
  },
  projects: {
    images: {
      repo: "/hq/anchor",
      connection: "one",
      repos: {
        acmeco: { path: "/hq/acmeco" },
        production: { path: "/hq/production" },
      },
    },
    legacy: { repo: "/hq/legacy", connection: "one" },
  },
} satisfies Config;

test("named projects require explicit repository selection rather than the TL anchor", () => {
  expect(selectRepository(config, "images").ok).toBe(false);
  expect(selectRepository(config, "images", "missing").ok).toBe(false);
  expect(selectRepository(config, "images", "production")).toEqual({
    ok: true,
    value: {
      path: "/hq/production",
      key: "production",
      commands: undefined,
    },
  });
  expect(projectRepositories(config, "images").map((r) => r.path)).toEqual([
    "/hq/acmeco",
    "/hq/production",
  ]);
});

test("legacy projects preserve their single checkout without named selection", () => {
  expect(selectRepository(config, "legacy")).toEqual({
    ok: true,
    value: { path: "/hq/legacy", commands: undefined },
  });
  expect(selectRepository(config, "legacy", "acmeco").ok).toBe(false);
});

test("repository identities cannot silently refer to different checkouts", () => {
  expect(Config.safeParse(config).success).toBe(true);
  expect(
    Config.safeParse({
      ...config,
      projects: {
        ...config.projects,
        other: {
          repo: "/hq/other",
          connection: "one",
          repos: { acmeco: { path: "/another/acmeco" } },
        },
      },
    }).success,
  ).toBe(false);
  expect(
    Config.safeParse({
      ...config,
      projects: { ...config.projects, acmeco: { repo: "/different", connection: "one" } },
    }).success,
  ).toBe(false);
});

test("repository verification commands override the project commands", () => {
  const shared = [{ argv: ["shared-check"], timeout_ms: 1000 }];
  const own = [{ argv: ["production-check"], timeout_ms: 1000 }];
  const configured: Config = {
    ...config,
    projects: {
      images: {
        ...config.projects.images,
        verification_commands: shared,
        repos: {
          acmeco: { path: "/hq/acmeco" },
          production: { path: "/hq/production", verification_commands: own },
        },
      },
    },
  };
  expect(selectRepository(configured, "images", "production")).toEqual({
    ok: true,
    value: { key: "production", path: "/hq/production", commands: own },
  });
  expect(selectRepository(configured, "images", "acmeco")).toEqual({
    ok: true,
    value: { key: "acmeco", path: "/hq/acmeco", commands: shared },
  });
});

const NONE: CardRepoSources = { stored: [], flags: [], lines: [] };
const keys = (from: Partial<CardRepoSources>, project = "images") => {
  const got = resolveCardRepos(config, project, { ...NONE, ...from });
  return got.ok ? got.value.map((r) => r.key) : got.error;
};

test("repoLines reads each Repo line once, in order", () => {
  expect(
    repoLines("a\nRepo: acmeco\n  Repo:  production \nRepo: acmeco\nRepos: x\nRepo: a b"),
  ).toEqual(["acmeco", "production"]);
});

test("a card's repos come from the membership, the flags, the prior session, then the lines", () => {
  const all = { stored: ["production"], flags: [], prior: "acmeco", lines: ["acmeco"] };
  expect(keys(all)).toEqual(["production"]);
  expect(keys({ ...all, stored: [], flags: ["production", "acmeco"] })).toEqual([
    "production",
    "acmeco",
  ]);
  expect(keys({ prior: "acmeco", lines: ["production"] })).toEqual(["acmeco"]);
  expect(keys({ prior: "gone", lines: ["production"] })).toEqual(["production"]);
  expect(keys({ lines: ["acmeco", "production"] })).toEqual(["acmeco", "production"]);
  // Several lines name the card's repositories; a prior session of one repo does not hide them.
  expect(keys({ prior: "acmeco", lines: ["production", "acmeco"] })).toEqual([
    "production",
    "acmeco",
  ]);
});

test("flags equal to the membership pass; other flags, a repeated flag and an unknown key are refused", () => {
  const stored = ["acmeco", "production"];
  expect(keys({ stored, flags: stored })).toEqual(stored);
  expect(keys({ stored, flags: ["production", "acmeco"] })).toBe(
    "the card's repositories are acmeco, production; --repo production, acmeco differs",
  );
  expect(keys({ flags: ["acmeco", "acmeco"] })).toBe("--repo names a repository twice");
  expect(keys({ flags: ["acmeco", "missing"] })).toContain("missing");
  expect(keys({ lines: ["acmeco", "missing"] })).toContain("missing");
  expect(keys({})).toContain("--repo");
});

test("a project with no named repos keeps its one checkout", () => {
  const got = resolveCardRepos(config, "legacy", NONE);
  expect(got).toEqual({ ok: true, value: [{ path: "/hq/legacy", commands: undefined }] });
  expect(keys({ flags: ["acmeco"] }, "legacy")).toBe("project legacy has no named repositories");
});

test("flags may add repos to what devd knows of the card, but never leave one out", () => {
  const out = "leaves out production";
  expect(keys({ prior: "production", flags: ["acmeco"] })).toContain(out);
  expect(keys({ prior: "production", flags: ["acmeco", "production"] })).toEqual([
    "acmeco",
    "production",
  ]);
  expect(keys({ prior: "production", flags: ["production", "acmeco"] })).toEqual([
    "production",
    "acmeco",
  ]);
  expect(keys({ lines: ["production"], flags: ["acmeco"] })).toContain(out);
  expect(keys({ lines: ["acmeco", "production"], flags: ["acmeco"] })).toContain(out);
  expect(keys({ prior: "production", flags: ["acmeco"], override: true })).toEqual(["acmeco"]);
  expect(keys({ prior: "gone", flags: ["acmeco"] })).toEqual(["acmeco"]);
  expect(keys({ flags: ["acmeco"] })).toEqual(["acmeco"]);
});
