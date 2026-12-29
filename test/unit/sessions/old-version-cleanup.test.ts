import { expect, test } from "bun:test";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

async function setup(names: string[], linked: string | null, liveVersion?: string) {
  const mod = await import("../../../src/sessions/done-cleanup.ts").catch(() => null);
  expect(mod?.cleanDoneUnits).toBeDefined();
  const home = tempDir();
  const bin = join(home, ".devd", "bin");
  for (const n of names) {
    mkdirSync(join(bin, n), { recursive: true });
    writeFileSync(join(bin, n, "devd"), "x");
  }
  mkdirSync(join(home, ".local", "bin"), { recursive: true });
  if (linked !== null) symlinkSync(join(bin, linked, "devd"), join(home, ".local", "bin", "devd"));
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(join(home, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  if (liveVersion !== undefined)
    store.insertSession(
      {
        session_id: "00000000-0000-4000-8000-000000000001",
        name: "eng:A-1",
        role: "engineer",
        card_id: "A-1",
        project: "p1",
        machine: "hq",
        runtime: "claude",
        handle: "h",
        cwd: "/w",
        status: "running",
        started_at: 5_000,
      },
      { devd_version: liveVersion },
    );
  const run = () =>
    mod?.cleanDoneUnits({
      store,
      runner: new StubRunner(),
      clock,
      hq: "hq",
      binHome: home,
    });
  const left = () => names.filter((n) => existsSync(join(bin, n)));
  return { run, left, home, bin };
}

const six = ["0.9.10", "0.9.11", "0.9.12", "0.9.13", "0.9.14", "0.9.15"];

test("keeps the linked version and the two newest others", async () => {
  const t = await setup(six, "0.9.15");
  await t.run();
  expect(t.left()).toEqual(["0.9.13", "0.9.14", "0.9.15"]);
});

test("never removes the linked version, even when it is old", async () => {
  const t = await setup(six, "0.9.11");
  await t.run();
  expect(t.left()).toEqual(["0.9.11", "0.9.14", "0.9.15"]);
});

test("removes nothing when the link is missing", async () => {
  const t = await setup([...six, "tmp"], null);
  await t.run();
  expect(t.left()).toEqual([...six, "tmp"]);
});

test("removes nothing when the link is dangling", async () => {
  const t = await setup(six, null);
  symlinkSync(join(t.bin, "9.9.9", "devd"), join(t.home, ".local", "bin", "devd"));
  await t.run();
  expect(t.left()).toEqual(six);
});

test("removes nothing when the link points outside the bin directory", async () => {
  const t = await setup(six, null);
  const other = join(t.home, "elsewhere", "0.9.15");
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, "devd"), "x");
  symlinkSync(join(other, "devd"), join(t.home, ".local", "bin", "devd"));
  await t.run();
  expect(t.left()).toEqual(six);
});

test("leaves a directory that is not a version number", async () => {
  const t = await setup([...six, "tmp"], "0.9.15");
  await t.run();
  expect(existsSync(join(t.bin, "tmp"))).toBe(true);
  expect(t.left()).toEqual(["0.9.13", "0.9.14", "0.9.15", "tmp"]);
});

test("keeps the version of a live session", async () => {
  const t = await setup(six, "0.9.15", "0.9.10");
  await t.run();
  expect(t.left()).toEqual(["0.9.10", "0.9.13", "0.9.14", "0.9.15"]);
});

test("a second cleanup removes nothing and does not error", async () => {
  const t = await setup(six, "0.9.15");
  await t.run();
  await t.run();
  expect(t.left()).toEqual(["0.9.13", "0.9.14", "0.9.15"]);
});

test("removes nothing when the linked version directory is a link to outside", async () => {
  const t = await setup(six.slice(0, 5), null);
  const other = join(t.home, "elsewhere");
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, "devd"), "x");
  symlinkSync(other, join(t.bin, "0.9.15"));
  symlinkSync(join(t.bin, "0.9.15", "devd"), join(t.home, ".local", "bin", "devd"));
  await t.run();
  expect(t.left()).toEqual(six.slice(0, 5));
});
