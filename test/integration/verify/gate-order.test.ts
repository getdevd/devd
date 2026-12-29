import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { Store } from "../../../src/core/store.ts";
import { verifyCard } from "../../../src/verify/verify.ts";
import { FIX_COMMAND, SandboxRepo, TEST_FILE } from "../../helpers/sandbox-repo.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CARD = CardId.parse("C-1");
const NO_BEHAVIOUR = { no_behaviour: "a refactor" };

function storeOf(repo: SandboxRepo): Store {
  const store = Store.open(join(repo.home, ".devd", "devd.db"), new FakeClock());
  if (!store.ok) throw new Error(store.error.kind);
  return store.value;
}

function depsOf(repo: SandboxRepo, store: Store) {
  const clock = new FakeClock(1000);
  return {
    clock,
    logger: new MemoryLogger(clock),
    env: repo.env(),
    store,
    lockDir: tempDir(),
    notice: () => {},
    reviewPassed: async () => true,
  };
}

/** A bare origin that holds main, a pre-push hook that records its input, and a marker script. */
async function setup(repo: SandboxRepo, config: Record<string, unknown>, hookExit: number | null) {
  const origin = join(repo.scratch, "origin.git");
  await repo.git(["init", "-q", "--bare", origin]);
  await repo.git(["remote", "add", "origin", origin]);
  await repo.git(["push", "-q", "origin", "main"]);
  await repo.git(["fetch", "-q", "origin"]);
  const marker = join(repo.scratch, "targeted-ran");
  const script = join(repo.scratch, "targeted.sh");
  writeFileSync(script, `#!/bin/sh\ntouch ${marker}\n`);
  chmodSync(script, 0o755);
  repo.config({
    ...config,
    verify: { targeted_cmd: `${script} {files}`, test_globs: ["test/**/*.test.ts"] },
  });
  const record = join(repo.scratch, "hook-input");
  if (hookExit !== null) {
    const hook = join(repo.dir, ".git", "hooks", "pre-push");
    mkdirSync(join(repo.dir, ".git", "hooks"), { recursive: true });
    writeFileSync(hook, `#!/bin/sh\necho "$@" > ${record}\ncat >> ${record}\nexit ${hookExit}\n`);
    chmodSync(hook, 0o755);
  }
  await repo.commitFix();
  return { record, marker, origin };
}

const FIX = { fix_check: { test_files: [TEST_FILE], command: FIX_COMMAND } };

async function staticRun(repo: SandboxRepo, check: unknown) {
  const store = storeOf(repo);
  try {
    return await verifyCard(
      { card: CARD, checkPath: repo.check(check), cwd: repo.dir },
      depsOf(repo, store),
    );
  } finally {
    store.close();
  }
}

test("verify does not start the pre-push hook in the static stage or the build-only stage", async () => {
  const repo = await SandboxRepo.create();
  const { record, marker } = await setup(repo, { ship_mode: "direct" }, 1);
  const out = await staticRun(repo, FIX);
  expect(out.error).toBeNull();
  expect(existsSync(record)).toBe(false);
  expect(existsSync(marker)).toBe(true);

  const build = await SandboxRepo.create();
  const built = join(build.scratch, "built");
  const second = await setup(
    build,
    { ship_mode: "direct", test: undefined, test_report: undefined, build_only: ["touch", built] },
    1,
  );
  const result = await staticRun(build, NO_BEHAVIOUR);
  expect(result.error).toBeNull();
  expect(existsSync(second.record)).toBe(false);
  expect(existsSync(built)).toBe(true);
});
