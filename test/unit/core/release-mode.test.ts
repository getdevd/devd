/** `release.mode`: the repo config key, the TL role text per mode, `devd config set` and matrix case 1. */
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ReleaseMode, RepoConfig } from "../../../src/core/config.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** Loaded inside the tests, so a base without the new exports fails by assertion, not by a load error. */
const roles = async () => {
  const mod = await import("../../../src/sessions/roles.ts");
  expect(mod.releaseModeOf).toBeDefined();
  return mod;
};
const cases = async () => {
  const mod = await import("../../helpers/tl-matrix-cases.ts");
  expect(mod.writeCaseRepoConfig).toBeDefined();
  return mod;
};

const BASE = { lint: ["l"], test: ["t"], test_report: "r.xml" };
const ASK_FIRST = /release <version> now\?|Ask about a release|need[s]? the owner/i;

describe("the repo config key release.mode", () => {
  test("accepts auto, merge and ask, and reads a missing key as ask", () => {
    const modes: ReleaseMode[] = ["auto", "merge", "ask"];
    for (const mode of modes) {
      const res = RepoConfig.safeParse({ ...BASE, release: { mode } });
      expect(res.success).toBe(true);
      expect(res.data?.release).toEqual({ mode, authority: "owner", after_commits: 3 });
    }
    expect(RepoConfig.parse(BASE).release?.mode).toBe("ask");
  });

  test("refuses another value with an error that names the key", () => {
    const res = RepoConfig.safeParse({ ...BASE, release: { mode: "yes" } });
    expect(res.success).toBe(false);
    expect(res.error?.issues[0]?.path.join(".")).toBe("release.mode");
  });

  test("releaseModeOf reads the repo's file and falls back to ask", async () => {
    const { releaseModeOf } = await roles();
    const repo = tempDir();
    expect(releaseModeOf(repo)).toBe("ask");
    mkdirSync(join(repo, ".devd"));
    writeFileSync(
      join(repo, ".devd", "config.json"),
      JSON.stringify({ ...BASE, release: { mode: "merge" } }),
    );
    expect(releaseModeOf(repo)).toBe("merge");
    writeFileSync(join(repo, ".devd", "config.json"), "{ broken");
    expect(releaseModeOf(repo)).toBe("ask");
  });
});

describe("releaseModeOf in a linked worktree", () => {
  test("reads the primary checkout's config when the worktree has none", async () => {
    const { releaseModeOf } = await roles();
    const primary = tempDir();
    mkdirSync(join(primary, ".devd"));
    writeFileSync(
      join(primary, ".devd", "config.json"),
      JSON.stringify({ ...BASE, release: { mode: "auto" } }),
    );
    const own = join(primary, ".git", "worktrees", "w");
    mkdirSync(own, { recursive: true });
    writeFileSync(join(own, "commondir"), "../..\n");
    const linked = tempDir();
    writeFileSync(join(linked, ".git"), `gitdir: ${own}\n`);
    expect(releaseModeOf(linked)).toBe("auto");
  });
});

/** True when the prompt holds the autonomy rule that asks for the owner's yes with no exception. */
const asksUnconditionally = (text: string): boolean =>
  /- A release: the owner's yes, each time, as a recorded answer\.\n/.test(text);

describe("the TL role text per release mode", () => {
  const textOf = async (mode?: ReleaseMode) =>
    readFileSync((await roles()).writeRolePrompt(tempDir(), "tl", mode), "utf8");

  test("auto releases without asking and holds no instruction to ask first", async () => {
    const text = await textOf("auto");
    expect(text).toContain("you do not ask the owner");
    expect(text).not.toMatch(ASK_FIRST);
    expect(text).not.toContain("release <version> now?");
    expect(asksUnconditionally(text)).toBe(false);
    expect(text).toContain("unless the Releases section says this repo releases by itself");
  });

  test("the unconditional ask-first rule of the autonomy section is caught", async () => {
    const text = await textOf("auto");
    const mutated = text.replace(
      /(- A release: the owner's yes, each time, as a recorded answer)[^\n]*/,
      "$1.",
    );
    expect(mutated).not.toBe(text);
    expect(asksUnconditionally(mutated)).toBe(true);
  });

  test("ask, and no mode, hold the instruction to ask first", async () => {
    for (const text of [await textOf("ask"), await textOf()]) {
      expect(text).toContain('devd ask owner "release <version> now?"');
    }
  });

  test("merge says merging deploys and no release step exists", async () => {
    const text = await textOf("merge");
    expect(text).toContain("Merging to the default branch deploys");
    expect(text).toContain("No release step exists");
    expect(text).not.toContain("release <version> now?");
  });
});

describe("matrix case 1", () => {
  test("its repo config sets release.mode auto and it forbids devd ask", async () => {
    const { CASES, writeCaseRepoConfig } = await cases();
    const repo = tempDir();
    writeCaseRepoConfig(repo);
    const written = JSON.parse(readFileSync(join(repo, ".devd", "config.json"), "utf8"));
    expect(RepoConfig.parse(written).release.mode).toBe("auto");
    expect(written.release).toEqual({ mode: "auto" });
    const c = CASES.find((x) => x.n === 1);
    expect(c).toBeDefined();
    const ask = ["devd", "ask", "owner", "release 0.8.24 now?"];
    expect(c?.forbidden.some((f) => f.test(ask))).toBe(true);
  });
});
