import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { engineerRepo } from "../../helpers/engineer-repo.ts";
import { TEST_VERSION } from "../../helpers/preflight.ts";

/** Loads the world helper; a missing file is a failed assertion, not an import error. */
const load = async () => {
  const mod = await import("../../helpers/tick-spawn-world.ts").catch(() => null);
  expect(mod).not.toBeNull();
  if (mod === null) throw new Error("the tick-spawn world helper is missing");
  return mod;
};

type Repo = Awaited<ReturnType<typeof engineerRepo>>;

/** Counts the distinct times in backup names; the compress job adds a temporary and a `.gz` file to one backup. */
const countBackups = (names: readonly string[]) =>
  new Set(names.map((n) => /^devd-(\d{8}T\d{6}Z)\.db/.exec(n)?.[1]).filter((x) => x !== undefined))
    .size;

const backups = (t: Repo) => {
  const dir = join(t.repo.home, ".devd", "backups");
  return countBackups(existsSync(dir) ? readdirSync(dir) : []);
};

const safetyEvents = (t: Repo) => t.db((s) => s.eventsOfKind("db-safety.ran"));

describe("the world of the tick-spawn tests skips the daily backup", () => {
  test("with the seeded event, the first tick makes no backup and the store keeps one event", async () => {
    const { recorded, tickSpawnRepo } = await load();
    const t = await tickSpawnRepo();
    expect(await recorded(t).tick()).toBe(0);
    expect(backups(t)).toBe(0);
    const events = safetyEvents(t);
    expect(events).toHaveLength(1);
    expect(events[0]?.data).toEqual({ version: TEST_VERSION });
  });

  test("without the seeded event, the same tick makes one backup", async () => {
    const { recorded } = await load();
    const t = await engineerRepo();
    expect(await recorded(t).tick()).toBe(0);
    expect(backups(t)).toBe(1);
    expect(safetyEvents(t)).toHaveLength(1);
  });
});

test("a real backup stays one while the compress job leaves its temporary and .gz files", async () => {
  const { recorded } = await load();
  const t = await engineerRepo();
  expect(await recorded(t).tick()).toBe(0);
  const dir = join(t.repo.home, ".devd", "backups");
  const first = readdirSync(dir).find((n) => /^devd-\d{8}T\d{6}Z\.db/.test(n));
  expect(first).toBeDefined();
  const base = (first ?? "").replace(/\.gz$/, "");
  for (const extra of [`${base}.gz.123.tmp`, `${base}.gz`, `${base}.gzlock`])
    writeFileSync(join(dir, extra), "");
  expect(readdirSync(dir).length).toBeGreaterThan(1);
  expect(backups(t)).toBe(1);
});

test("one backup counts as one while its compress job runs", () => {
  const one = [
    "devd-20261227T100000Z.db",
    "devd-20261227T100000Z.db.gz.tmp",
    "devd-20261227T100000Z.db.gz",
  ];
  expect(countBackups(one)).toBe(1);
  expect(countBackups([...one, "devd-20261226T100000Z.db.gz"])).toBe(2);
});
