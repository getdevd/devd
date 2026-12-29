/** A one-machine install: `hq` takes Engineers, and doctor suggests slots from cores and memory. */
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { doctorCommand } from "../../../src/cli/doctor.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { takesEngineers } from "../../../src/sessions/place.ts";
import { fakeTransport, ran } from "../../helpers/fake-transport.ts";
import { homeWith, run } from "../../helpers/hq-world.ts";
import { writeClaudePlugins } from "../../helpers/plugin.ts";
import { fakeProbe, TEST_VERSION, whichAll } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

const clock = new FakeClock(1_700_000_000_000);
const ssh = { host: "h", user: "u", key: "/k" };

describe("takesEngineers", () => {
  const alone = { hq: { slots: 4 } };
  const withRemote = { hq: { slots: 4 }, w1: { slots: 1, ssh } };

  test("hq alone with the key unset takes Engineers", () => {
    expect(takesEngineers("hq", alone.hq, alone)).toBe(true);
  });
  test("an explicit false on hq alone wins", () => {
    const m = { hq: { slots: 4, engineers: false } };
    expect(takesEngineers("hq", m.hq, m)).toBe(false);
  });
  test("hq with a remote machine and the key unset takes none", () => {
    expect(takesEngineers("hq", withRemote.hq, withRemote)).toBe(false);
  });
  test("hq with a remote machine and the key true takes Engineers", () => {
    const m = { ...withRemote, hq: { slots: 4, engineers: true } };
    expect(takesEngineers("hq", m.hq, m)).toBe(true);
  });
});

describe("config set machines.hq.engineers", () => {
  function set(machines: object) {
    const home = homeWith({ projects: { devd: { repo: tempDir() } }, machines });
    mkdirSync(join(home, ".devd", "locks"));
    Store.open(join(home, ".devd", "devd.db"), clock);
    return run(["config", "set", "machines.hq.engineers", "true"], {
      home,
      clock,
      env: { DEVD_ROLE: "tl" },
    }).then((r) => ({ r, home }));
  }

  test("is accepted when hq is the only machine", async () => {
    const { r, home } = await set({ hq: { slots: 4 } });
    expect(r.code).toBe(0);
    const saved = JSON.parse(readFileSync(join(home, ".devd", "config.json"), "utf8"));
    expect(saved.machines.hq.engineers).toBe(true);
  });
  test("is refused when a remote machine is listed", async () => {
    const { r } = await set({ hq: { slots: 4 }, w1: { slots: 1, ssh } });
    expect(r.code).toBe(2);
    expect(r.err).toContain("machines.hq.engineers cannot be true on hq; Engineers stay off it");
  });
});

describe("doctor suggested slots", () => {
  async function slots(cores: number, memory_gib: number) {
    const home = tempDir();
    mkdirSync(join(home, ".devd"), { recursive: true });
    writeClaudePlugins(home);
    writeFileSync(join(home, ".devd", "config.json"), "{}");
    let out = "";
    const never = (what: string) => () => {
      throw new Error(`no ${what}`);
    };
    const deps: CliDeps = {
      clock,
      env: { HOME: home, PATH: "/usr/bin" },
      cwd: home,
      out: (t) => {
        out += t;
      },
      err: () => {},
      which: (c) => (c === "devd" ? "/usr/bin/devd" : whichAll(c)),
      tracker: never("tracker"),
      reviewer: never("reviewer"),
      verifyResults: never("verify results"),
      runner: never("runner"),
      codeHost: never("code host"),
      git: never("git"),
      readStdin: async () => "",
      probe: fakeProbe({ cores, memory_gib }),
      version: TEST_VERSION,
      transport: fakeTransport([]),
      exec: async () => ran(0, "{}"),
    };
    await doctorCommand([], deps);
    return out.match(/^suggested slots: (\d+)$/m)?.[1];
  }

  test("8 cores and 32 GiB give 2", async () => expect(await slots(8, 32)).toBe("2"));
  test("16 cores and 8 GiB give 2", async () => expect(await slots(16, 8)).toBe("2"));
  test("2 cores and 32 GiB give 1", async () => expect(await slots(2, 32)).toBe("1"));
});
