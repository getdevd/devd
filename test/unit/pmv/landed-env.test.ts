import { describe, expect, test } from "bun:test";
import type { PmvEnvironment } from "../../../src/core/config.ts";

// Loaded here and asserted, so a base without the module fails by assertion.
const environmentShows: typeof import("../../../src/pmv/landed-env.ts").environmentShows = async (
  ...args
) => {
  const mod = await import("../../../src/pmv/landed-env.ts").catch(() => null);
  expect(mod?.environmentShows).toBeDefined();
  if (mod === null) throw new Error("no landed-env module");
  return mod.environmentShows(...args);
};

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const at = { repo: "/r", commit: COMMIT, version: "1.2.3" };
const web: PmvEnvironment = {
  name: "staging",
  base_url: "https://s.example.test",
  version_path: "/version",
};

const reads = (body: string | Error, tag: readonly string[] | null = null) => ({
  inTag: async () => tag,
  get: async () => {
    if (body instanceof Error) throw body;
    return { status: 200, body };
  },
});

describe("environmentShows", () => {
  test("a web environment shows the commit when its version page names it", async () => {
    expect(await environmentShows(web, at, reads(`build ${COMMIT}`))).toBe("yes");
    expect(await environmentShows(web, at, reads(`build ${COMMIT.slice(0, 12)}`))).toBe("yes");
  });

  test("a version page that names another build says no, and one that fails says unknown", async () => {
    expect(await environmentShows(web, at, reads("build ffffffffffff"))).toBe("no");
    expect(await environmentShows(web, at, reads(new Error("refused")))).toBe("unknown");
  });

  test("a web environment with no version page is not shown, and no read is made", async () => {
    const plain: PmvEnvironment = { name: "s", base_url: "https://s.example.test" };
    let gets = 0;
    const r = {
      ...reads("anything"),
      get: async () => {
        gets++;
        return { status: 200, body: "x" };
      },
    };
    expect(await environmentShows(plain, at, r)).toBe("unknown");
    expect(gets).toBe(0);
  });

  test("an environment that declares no version page counts as shown with no read", async () => {
    const declared: PmvEnvironment = {
      name: "s",
      base_url: "https://s.example.test",
      no_version_page: true,
    };
    let gets = 0;
    const r = {
      ...reads("anything"),
      get: async () => {
        gets++;
        return { status: 200, body: "x" };
      },
    };
    expect(await environmentShows(declared, at, r)).toBe("yes");
    expect(gets).toBe(0);
  });

  test("no environment is not shown", async () => {
    expect(await environmentShows(undefined, at, reads("anything"))).toBe("unknown");
  });

  test("the installed devd shows the commit when the tag of its version holds it", async () => {
    const installed: PmvEnvironment = { name: "hq", installed: true };
    expect(await environmentShows(installed, at, reads("", [COMMIT]))).toBe("yes");
    expect(await environmentShows(installed, at, reads("", []))).toBe("no");
    expect(await environmentShows(installed, at, reads("", null))).toBe("unknown");
  });
});
