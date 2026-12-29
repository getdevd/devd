/**
 * scripts/install.sh removes old version directories and serialises installs with a lock.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execHeld, PKG_VERSION } from "../../helpers/cli.ts";
import { INSTALL_MS, install, machine, smallBinary } from "../../helpers/install-machine.ts";
import { realClock, waitForFile } from "../../helpers/race.ts";

const HOUR_S = 3600;

/** A version directory under the machine's `~/.devd/bin` that was installed `ageHours` ago. */
function oldVersion(home: string, name: string, ageHours: number): string {
  const dir = join(home, ".devd", "bin", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "devd"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const at = realClock.now() / 1000 - ageHours * HOUR_S;
  utimesSync(dir, at, at);
  return dir;
}

describe("install.sh and old versions", () => {
  test("removes versions older than a day that no link points at", async () => {
    const env = machine(PKG_VERSION, smallBinary(PKG_VERSION));
    const a = oldVersion(env.home, "0.0.1", 48);
    const b = oldVersion(env.home, "0.0.2", 48);
    const c = oldVersion(env.home, "0.0.3", 48);
    const d = oldVersion(env.home, "0.0.4", 1);
    mkdirSync(join(env.home, ".local", "bin"), { recursive: true });
    symlinkSync(join(b, "devd"), join(env.home, ".local", "bin", "devd"));
    const systemLink = join(env.root, "system", "devd");
    mkdirSync(join(env.root, "system"));
    // A relative system link, as a hand-made link can be.
    symlinkSync(join("..", "home", ".devd", "bin", "0.0.1", "devd"), systemLink);

    const res = await install(env, PKG_VERSION, {
      DEVD_SKIP_PLUGIN: "1",
      DEVD_SYSTEM_LINK: systemLink,
    });

    expect(res.output).not.toContain("install.sh:");
    expect(res.code).toBe(0);
    const e = join(env.home, ".devd", "bin", PKG_VERSION);
    expect([a, d, e].map((dir) => existsSync(dir))).toEqual([true, true, true]);
    expect([b, c].map((dir) => existsSync(dir))).toEqual([false, false]);
  }, 70_000);

  test("waits for the install lock that another process holds", async () => {
    const env = machine(PKG_VERSION, smallBinary(PKG_VERSION));
    const bin = join(env.home, ".devd", "bin");
    mkdirSync(bin, { recursive: true });
    mkdirSync(join(env.home, ".local", "bin"), { recursive: true });
    // The holder keeps the lock until the release file exists.
    const held = join(env.root, "held");
    const release = join(env.root, "release-lock");
    const holder = execHeld({
      cmd: join(env.bin, "flock"),
      args: [
        join(bin, ".lock"),
        join(env.bin, "sh"),
        "-c",
        `: > "${held}"; while [ ! -e "${release}" ]; do /bin/sleep 0.1; done`,
      ],
      purpose: "test: hold the install lock",
      timeoutMs: INSTALL_MS,
      env: { PATH: env.bin },
    });
    await waitForFile(held);

    const running = install(env, PKG_VERSION, { DEVD_SKIP_PLUGIN: "1" });
    await realClock.sleep(3000);
    const e = join(bin, PKG_VERSION);
    expect(existsSync(e)).toBe(false);

    writeFileSync(release, "");
    await holder.done;
    const res = await running;
    expect(res.code).toBe(0);
    expect(existsSync(join(e, "devd"))).toBe(true);
  }, 70_000);
});
