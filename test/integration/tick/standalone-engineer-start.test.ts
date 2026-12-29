/**
 * On a standalone install (no `machines`, no `hq`) with no lead session, one tick pass starts the
 * Engineer of a ready card on the main machine. The same config with a `machines` table that
 * lists no usable worker starts nothing, as before.
 */
import { expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../../../src/cli/router.ts";
import { engineerRepo } from "../../helpers/engineer-repo.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { roomyWorker } from "../../helpers/roomy-worker.ts";
import { passSpec } from "../../helpers/spec-pass.ts";

setDefaultTimeout(60_000);

async function rig(extra: Record<string, unknown>) {
  const h = await engineerRepo();
  const path = join(h.repo.home, ".devd", "config.json");
  const original = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(
    path,
    JSON.stringify({ ...original, tick: { auto_spawn: true, start_without_tl: true }, ...extra }),
  );
  h.db((s) => passSpec(s, "A-1"));
  const { factory } = fakeFactory({ one: h.tracker });
  const deps = { ...h.depsOf(h.repo.dir, { DEVD_ROLE: "tl" }).deps, tracker: factory };
  const spawned: string[][] = [];
  const tick = () =>
    main(["tick"], {
      ...deps,
      tick: {
        seams: {
          worker: roomyWorker,
          spawn: async (argv, cwd) => {
            spawned.push([...argv]);
            let stdout = "";
            let stderr = "";
            const exitCode = await main(argv, {
              ...deps,
              cwd,
              out: (s) => {
                stdout += s;
              },
              err: (s) => {
                stderr += s;
              },
            });
            return { exitCode, stdout, stderr };
          },
        },
      },
    });
  return { h, spawned, tick };
}

test("a standalone install with no lead starts the Engineer on the main machine", async () => {
  const t = await rig({});
  expect(await t.tick()).toBe(0);
  expect(t.spawned.map((a) => a[3])).toContain("A-1");
  expect(t.spawned[0]).toContain("--machine");
  expect(t.spawned[0]).not.toContain("--no-hq");
  const rows = t.h.db((s) => s.listSessions().filter((r) => r.role === "engineer"));
  expect(rows.map((r) => r.card_id)).toContain("A-1");
  expect(rows.every((r) => r.machine === "hq")).toBe(true);
  expect(t.h.db((s) => s.listSessions().filter((r) => r.role === "tl"))).toEqual([]);
});

test("a config with an unusable machines table keeps the fleet path and starts nothing", async () => {
  const t = await rig({
    machines: { w1: { slots: 1, ssh: { host: "h", user: "u", key: "/k" }, repos: { p1: ["/w"] } } },
  });
  await t.tick();
  expect(t.h.db((s) => s.listSessions().filter((r) => r.machine === "hq"))).toEqual([]);
});
