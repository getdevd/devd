/** `fetched` writes no temporary ref, so another call can never meet one while it lists refs. */
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { fetched } from "../../../src/cli/spec-origin-check.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { boundedGitIn, boundedGitRunner } from "../../helpers/bounded-git.ts";
import { tempDir } from "../../helpers/tmp.ts";

test("the refs under refs/devd are empty right after each fetch, and the commit is the origin head", async () => {
  const root = tempDir("origin-noref-");
  const origin = join(root, "origin.git");
  const pusher = join(root, "pusher");
  const clone = join(root, "clone");
  await boundedGitIn(root, "init", "-q", "--bare", "-b", "main", origin);
  await boundedGitIn(root, "clone", "-q", origin, pusher);
  writeFileSync(join(pusher, "f.txt"), "0\n");
  await boundedGitIn(pusher, "add", ".");
  await boundedGitIn(pusher, "commit", "-qm", "c0");
  await boundedGitIn(pusher, "push", "-q", "origin", "HEAD:main");
  await boundedGitIn(root, "clone", "-q", origin, clone);
  const head = await boundedGitIn(pusher, "rev-parse", "HEAD");

  const listed: string[] = [];
  const git: CliDeps["git"] = () => async (req) => {
    const r = await boundedGitRunner(req);
    if (req.args[0] === "fetch")
      listed.push(await boundedGitIn(clone, "for-each-ref", "refs/devd"));
    return r;
  };
  const got = await fetched(
    { cwd: clone, env: { HOME: root }, clock: new FakeClock(1), out: () => {}, git },
    Config.parse({}),
    root,
    "k",
    clone,
  );
  expect(typeof got).toBe("object");
  if (typeof got === "string") return;
  expect(got.sha).toBe(head);
  expect(listed).toEqual([""]);
  expect(await boundedGitIn(clone, "for-each-ref", "refs/devd")).toBe("");
});
