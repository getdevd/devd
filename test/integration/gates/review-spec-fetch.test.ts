/**
 * The spec evidence checkout reads origin, not a checkout that lags it: the repo is fetched
 * first, and a failed fetch refuses with the fetch error and the hint.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type EvidenceScope, evidenceCheckout } from "../../../src/cli/review-spec-evidence.ts";
import { Config } from "../../../src/core/config.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { budget } from "../../helpers/budget.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

setDefaultTimeout(budget({ git: 30 }));

const scope: EvidenceScope = {
  project: "p",
  environment: "e",
  binding: "b",
  target: {
    origin: "http://127.0.0.1:9",
    credential_file: "/dev/null",
    access_identity: "tester",
  },
};

async function lagging() {
  const first = await GitRepo.create({ "a.txt": "a\n" });
  const origin = join(tempDir(), "origin.git");
  await first.git(["clone", "-q", "--bare", first.dir, origin]);
  // The same template: the same first commit as origin.
  const mine = await GitRepo.create({ "a.txt": "a\n" }, join(tempDir(), "mine"));
  await mine.git(["remote", "add", "origin", origin]);
  await first.git(["remote", "add", "up", origin]);
  first.write("new.txt", "fresh contents\n");
  await first.commitAll("add new file");
  await first.git(["push", "-q", "up", "HEAD:main"]);
  const config = Config.parse({
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
    projects: { p: { repo: mine.dir, connection: "c" } },
  });
  return { mine, origin, config };
}

describe("evidenceCheckout fetches origin first", () => {
  const deps = { clock: new SupervisedClock(1), logger: new MemoryLogger(new SupervisedClock(1)) };

  test("the checkout holds a file that origin gained after the clone", async () => {
    const { config } = await lagging();
    const made = await evidenceCheckout(config, scope, {}, deps);
    expect(made.ok).toBe(true);
    if (!made.ok) return;
    try {
      const file = join(made.value.dir, "new.txt");
      expect(existsSync(file)).toBe(true);
      expect(existsSync(file) ? readFileSync(file, "utf8") : "").toBe("fresh contents\n");
    } finally {
      made.value.remove();
    }
  });

  test("a failed fetch refuses with the error and the hint", async () => {
    const { mine, config } = await lagging();
    await mine.git(["remote", "set-url", "origin", join(tempDir(), "missing.git")]);
    const made = await evidenceCheckout(config, scope, {}, deps);
    expect(made.ok).toBe(false);
    if (made.ok) return;
    expect(made.error).toContain("git fetch origin failed");
    expect(made.error).toContain("run git fetch in the repo");
  });

  test("two repo keys that name one checkout by different paths fetch it once", async () => {
    const { mine, config } = await lagging();
    const link = join(tempDir(), "link");
    symlinkSync(mine.dir, link);
    // Each fetch runs this upload-pack and leaves one line in the count file.
    const count = join(tempDir(), "count");
    const pack = join(tempDir(), "pack.sh");
    writeFileSync(pack, `#!/bin/sh\necho x >> ${count}\nexec git-upload-pack "$@"\n`, {
      mode: 0o755,
    });
    await mine.git(["config", "remote.origin.uploadpack", pack]);
    const both = Config.parse({
      ...config,
      projects: {
        p: { ...config.projects?.p, repos: { p: { path: mine.dir }, q: { path: link } } },
      },
    });
    const made = await evidenceCheckout(both, scope, {}, deps);
    expect(made.ok).toBe(true);
    if (made.ok) made.value.remove();
    const fetches = existsSync(count) ? readFileSync(count, "utf8").trim().split("\n") : [];
    expect(fetches.filter((l) => l !== "")).toHaveLength(1);
  });
});
