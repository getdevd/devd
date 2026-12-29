import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RepoAddIo } from "../../../src/cli/deps.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadRepoConfig } from "../../../src/core/config.ts";
import type { ReleasePolicy } from "../../../src/sessions/roles.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

function bunRepo() {
  const root = tempDir();
  writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { test: "bun test" } }));
  writeFileSync(join(root, "bun.lock"), "");
  mkdirSync(join(root, ".git"));
  return root;
}
const cfgOf = (root: string) => join(root, ".devd", "config.json");
const readCfg = (root: string) => JSON.parse(readFileSync(cfgOf(root), "utf8"));

async function add(root: string, args: string[], io: RepoAddIo = {}) {
  const errs: string[] = [];
  const deps = {
    ...depsFor(
      { home: root, clock: new FakeClock() },
      () => {},
      (t) => errs.push(t),
    ),
    cwd: root,
    repoAdd: {
      isTTY: () => false,
      gate: async (_r: string, c: { test_report?: string | undefined }) => {
        mkdirSync(join(root, ".devd"), { recursive: true });
        writeFileSync(join(root, c.test_report ?? ""), "<testsuites/>");
        return { ok: true, detail: "" };
      },
      ...io,
    },
  };
  const mod = await import("../../../src/cli/repo-add.ts").catch(() => null);
  expect(mod?.repoCommand).toBeDefined();
  const code = await mod?.repoCommand(["add", root, "--default-branch", "main", ...args], deps);
  return { code: code ?? -1, err: errs.join("") };
}

const LIBRARY: ReleasePolicy = { mode: "merge", authority: "em" };
const SERVICE: ReleasePolicy = { mode: "ask", authority: "owner" };

describe("devd repo add --policy", () => {
  test("library and service write their release keys; other names write nothing", async () => {
    const cases: [string, ReleasePolicy][] = [
      ["library", LIBRARY],
      ["service", SERVICE],
    ];
    for (const [name, want] of cases) {
      const root = bunRepo();
      expect((await add(root, ["--policy", name])).code).toBe(0);
      expect(readCfg(root).release).toEqual(want);
    }
    for (const bad of ["Library", "", "other"]) {
      const root = bunRepo();
      expect((await add(root, ["--policy", bad])).code).not.toBe(0);
      expect(existsSync(cfgOf(root))).toBe(false);
    }
  });

  test("--policy with no value writes nothing", async () => {
    const root = bunRepo();
    expect((await add(root, ["--policy"])).code).not.toBe(0);
    expect(existsSync(cfgOf(root))).toBe(false);
  });

  test("no policy: library with no TTY; a TTY prompts, with one retry", async () => {
    const none = bunRepo();
    expect((await add(none, [])).code).toBe(0);
    expect(readCfg(none).release).toEqual(LIBRARY);

    const answers = (...a: string[]) => {
      const asked: string[] = [];
      return {
        asked,
        io: {
          isTTY: () => true,
          ask: async (q: string) => {
            asked.push(q);
            return a.shift() ?? "";
          },
        },
      };
    };
    const first = answers("service");
    const r1 = bunRepo();
    expect((await add(r1, [], first.io)).code).toBe(0);
    expect(readCfg(r1).release).toEqual(SERVICE);
    expect(first.asked).toHaveLength(1);

    const second = answers("nope", "library");
    const r2 = bunRepo();
    expect((await add(r2, [], second.io)).code).toBe(0);
    expect(readCfg(r2).release).toEqual(LIBRARY);
    expect(second.asked).toHaveLength(2);

    const bad = answers("nope", "still");
    const r3 = bunRepo();
    expect((await add(r3, [], bad.io)).code).not.toBe(0);
    expect(bad.asked).toHaveLength(2);
    expect(existsSync(cfgOf(r3))).toBe(false);
  });

  test("parses as RepoConfig; existing config is refused; overwrite keeps other keys", async () => {
    const lib = bunRepo();
    await add(lib, ["--policy", "library"]);
    const loaded = loadRepoConfig(cfgOf(lib));
    expect(loaded.ok && loaded.value.release.mode).toBe("merge");

    const svc = bunRepo();
    await add(svc, ["--policy", "service"]);
    const svcLoaded = loadRepoConfig(cfgOf(svc));
    expect(svcLoaded.ok && svcLoaded.value.release.mode).toBe("ask");
    expect(svcLoaded.ok && svcLoaded.value.release.authority).toBe("owner");

    const before = readFileSync(cfgOf(lib), "utf8");
    expect((await add(lib, ["--policy", "service"])).code).not.toBe(0);
    expect(readFileSync(cfgOf(lib), "utf8")).toBe(before);

    const kept = { ...JSON.parse(before), default_branch: "trunk", command_timeout_ms: 1234 };
    writeFileSync(cfgOf(lib), JSON.stringify(kept));
    expect((await add(lib, ["--policy", "service", "--overwrite"])).code).toBe(0);
    expect(readCfg(lib)).toEqual({ ...kept, release: SERVICE });
  });

  test("release role reads the written policy", async () => {
    const { releaseInstructions, releasePolicyOf } = await import("../../../src/sessions/roles.ts");
    const lib = bunRepo();
    await add(lib, ["--policy", "library"]);
    expect(releasePolicyOf(lib)).toMatchObject(LIBRARY);
    const text = releaseInstructions(releasePolicyOf(lib));
    expect(text).toContain("does not ask the owner");
    expect(text).toContain("the merge to main");

    const svc = bunRepo();
    await add(svc, ["--policy", "service"]);
    expect(releasePolicyOf(svc)).toMatchObject(SERVICE);
    const svcText = releaseInstructions(releasePolicyOf(svc));
    expect(svcText).toContain("The EM asks the owner before");
    expect(svcText).not.toContain("does not ask the owner");
  });
});
