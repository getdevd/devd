/**
 * `findPr` and `openPr` read the pull request's creation time from `gh` as epoch ms; a reply
 * without it is a bad response.
 */
import { expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MemoryLogger } from "../../../src/core/log.ts";
import { githubHost } from "../../../src/vcs/github.ts";
import { childEnv, withPath } from "../../helpers/env.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

const STUB = `#!/bin/sh
case "$1 $2" in
  "pr list") cat "$STUB_DIR/list.json" ;;
  "pr create") cat > /dev/null; echo "https://github.com/o/r/pull/7" ;;
esac
exit 0
`;

const CREATED = "2026-10-12T09:30:15Z";

const pr = (over: Record<string, unknown> = {}) => ({
  number: 7,
  url: "https://github.com/o/r/pull/7",
  state: "OPEN",
  headRefOid: "a".repeat(40),
  body: "",
  mergedAt: null,
  mergeCommit: null,
  changedFiles: 1,
  createdAt: CREATED,
  ...over,
});

async function hostWith(list: unknown) {
  const dir = tempDir();
  const bin = join(dir, "bin");
  writeFileSync(join(dir, "list.json"), JSON.stringify(list));
  await Bun.write(join(bin, "gh"), STUB);
  chmodSync(join(bin, "gh"), 0o755);
  const clock = new SupervisedClock();
  return githubHost({
    clock,
    logger: new MemoryLogger(clock),
    env: childEnv(dir, { PATH: withPath(bin), STUB_DIR: dir }),
    cwd: dir,
    timeoutMs: () => 10_000,
  });
}

test("findPr and openPr return the creation time in epoch milliseconds", async () => {
  const host = await hostWith([pr()]);
  const found = await host.findPr("devd/A-1");
  expect(found.ok && found.value?.createdAt).toBe(Date.parse(CREATED));
  const opened = await host.openPr({ branch: "devd/A-1", base: "main", title: "t", body: "b" });
  expect(opened.ok && opened.value.createdAt).toBe(Date.parse(CREATED));
});

test("a reply without createdAt is a bad response", async () => {
  const { createdAt: _drop, ...without } = pr();
  const host = await hostWith([without]);
  const found = await host.findPr("devd/A-1");
  expect(!found.ok && found.error.kind).toBe("bad-response");
  const opened = await host.openPr({ branch: "devd/A-1", base: "main", title: "t", body: "b" });
  expect(!opened.ok && opened.error.kind).toBe("bad-response");
});
