import { describe, expect, test } from "bun:test";
import { hqPublished } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { tempDir } from "../../helpers/tmp.ts";

function seam(env: Record<string, string>, repo?: string) {
  const slugs: string[] = [];
  const home = tempDir();
  const p = hqPublished(
    { env: { HOME: home, ...env }, clock: new FakeClock(1) },
    { log_path: `${home}/log`, ...(repo === undefined ? {} : { release: { repo } }) },
    async (req) => {
      slugs.push(String(req.args?.[4]));
      return ok({
        pid: 1,
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: "",
        stderr: "",
        truncated: false,
        durationMs: 1,
      });
    },
  );
  return { p, slugs };
}

describe("published seam repo source", () => {
  test("uses release.repo", async () => {
    const s = seam({}, "cfg/repo");
    await s.p("/r", "1.2.3");
    expect(s.slugs).toEqual(["cfg/repo"]);
  });
  test("the env value wins over release.repo", async () => {
    const s = seam({ DEVD_RELEASE_REPO: "env/repo" }, "cfg/repo");
    await s.p("/r", "1.2.3");
    expect(s.slugs).toEqual(["env/repo"]);
  });
  test("with neither, no gh call is made", async () => {
    const s = seam({});
    expect(await s.p("/r", "1.2.3")).toBe(true);
    expect(s.slugs).toEqual([]);
  });
});
