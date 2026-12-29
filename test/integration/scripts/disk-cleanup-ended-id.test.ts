/**
 * The card list prints bare ids; the devd store holds ids with the connection in front. The cleanup
 * compares each card in one form, so a card the store shows as ended goes though the list still prints
 * it, and a card of another connection with the same bare id stays.
 */
import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { exec, REPO_ROOT } from "../../helpers/cli.ts";
import { childEnv, withPath } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SCRIPT = join(REPO_ROOT, "scripts/disk-cleanup.sh");
const NOW = Date.UTC(2026, 11, 1, 12, 0, 0) / 1000;
const DAY = 86400;
setDefaultTimeout(50_000);

test("an ended card with a connection in front goes; open, in-use and other-connection cards stay", async () => {
  const root = tempDir();
  const home = join(root, "home");
  const bin = join(root, "bin");
  const coord = join(root, "coordination");
  const proc = join(root, "proc");
  for (const d of [join(home, ".devd"), bin, coord, proc]) mkdirSync(d, { recursive: true });
  writeFileSync(
    join(home, ".devd/config.json"),
    JSON.stringify({
      connections: {
        ca: { kind: "linear", workspace: "ws-a" },
        cb: { kind: "linear", workspace: "ws-b" },
      },
      projects: {
        pa: { repo: "/nonexistent", connection: "ca" },
        pb: { repo: "/nonexistent", connection: "cb" },
      },
    }),
  );
  writeFileSync(join(bin, "docker"), '#!/bin/sh\n[ "$1" = ps ]\n', { mode: 0o755 });
  const lists: Record<string, string> = {
    pa: '[{"id":"AGX-1","state":"Done"},{"id":"AGX-2","state":"In Progress"},{"id":"AGX-3","state":"Done"},{"id":"AGX-4","state":"Done"}]',
    pb: '[{"id":"AGX-4","state":"In Progress"}]',
  };
  writeFileSync(
    join(bin, "devd"),
    `#!/bin/sh\nif [ "$1" = tell ]; then exit 0; fi\ncase "$*" in\n${Object.entries(lists)
      .map(([p, j]) => `"card list --json --project ${p}") echo '${j}';;`)
      .join("\n")}\n*) exit 2;;\nesac\n`,
    { mode: 0o755 },
  );
  const opened = Store.open(join(home, ".devd/devd.db"), new FakeClock((NOW - 3 * DAY) * 1000));
  if (!opened.ok) throw new Error(opened.error.kind);
  for (const c of ["ws-a_AGX-1", "ws-a_AGX-3", "ws-a_AGX-4"])
    opened.value.appendEvent("card.done", { card: c });
  opened.value.close();
  // A live process in the folder of the ended card AGX-3.
  const folder = (owner: string) => {
    const d = join(coord, owner);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "f.txt"), "x".repeat(5000));
    writeFileSync(
      join(d, ".devd-temp"),
      `owner=${owner}\ncreated=${NOW - 3 * DAY}\nmax_age_s=99999999\n`,
    );
    const t = new Date((NOW - 3 * DAY) * 1000);
    utimesSync(d, t, t);
    return d;
  };
  const gone = folder("ws-a_AGX-1");
  const open = folder("ws-a_AGX-2");
  const used = folder("ws-a_AGX-3");
  const twinEnded = folder("ws-a_AGX-4");
  const twinOpen = folder("ws-b_AGX-4");
  mkdirSync(join(proc, "1111"), { recursive: true });
  symlinkSync(used, join(proc, "1111/cwd"));
  writeFileSync(
    join(proc, "1111/status"),
    `Name:\tidle\nState:\tS (sleeping)\nPPid:\t1\nUid:\t${process.getuid?.()}\t0\t0\t0\n`,
  );
  const res = await exec({
    cmd: "bash",
    args: [SCRIPT, "--apply"],
    purpose: "test: run the disk cleanup with ids of two connections",
    // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires.
    timeoutMs: 30_000,
    env: childEnv(home, {
      HOME: home,
      PATH: withPath(bin),
      DEVD_BARE_ID_COMPAT: "0",
      DEVD_CLEANUP_NOW: String(NOW),
      DEVD_CLEANUP_FREE_BYTES: String(10 ** 15),
      DEVD_CLEANUP_FLOOR_BYTES: String(10 ** 9),
      DEVD_CLEANUP_PROC: proc,
      DEVD_CLEANUP_COORD: coord,
      DEVD_CLEANUP_DEPLOY: join(root, "deploy"),
      DEVD_CLEANUP_PMV: join(root, "pmv"),
      DEVD_CLEANUP_TMP: join(root, "tmp"),
      DEVD_CLEANUP_TMPROOT: join(root, "tmproot"),
      DEVD_CLEANUP_REPORTED: join(root, "reported"),
    }),
  });
  expect(res.exitCode).toBe(0);
  expect(existsSync(gone)).toBe(false);
  expect(existsSync(open)).toBe(true);
  expect(existsSync(used)).toBe(true);
  // Both connections list AGX-4; only ws-a's ended. The ended one goes, the open one stays.
  expect(existsSync(twinOpen)).toBe(true);
  expect(existsSync(twinEnded)).toBe(false);
});
