/** install.sh puts ~/.local/bin on the PATH of the login shell that the user has. */

import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { INSTALL_MS, install, machine, smallBinary } from "../../helpers/install-machine.ts";

/** The text of ~/.zprofile; a missing file is empty text, so a test fails by assertion. */
const profile = (home: string) => {
  const path = join(home, ".zprofile");
  return existsSync(path) ? readFileSync(path, "utf8") : "";
};

const LINE = 'export PATH="$HOME/.local/bin:$PATH"';

test(
  "a zsh user gets .zprofile, even when a bash profile exists",
  async () => {
    const version = "9.9.7";
    const env = machine(version, smallBinary(version));
    writeFileSync(join(env.home, ".bash_profile"), "# mine\n");
    const res = await install(env, version, { SHELL: "/bin/zsh", DEVD_SKIP_PLUGIN: "1" });
    expect(res.code).toBe(0);
    expect(profile(env.home)).toContain(LINE);
    expect(readFileSync(join(env.home, ".bash_profile"), "utf8")).toBe("# mine\n");
  },
  INSTALL_MS + 10_000,
);

test(
  "a bash user keeps the bash profile choice",
  async () => {
    const version = "9.9.6";
    const env = machine(version, smallBinary(version));
    writeFileSync(join(env.home, ".bash_profile"), "# mine\n");
    const bash = await install(env, version, { SHELL: "/bin/bash", DEVD_SKIP_PLUGIN: "1" });
    expect(bash.code).toBe(0);
    expect(readFileSync(join(env.home, ".bash_profile"), "utf8")).toContain(LINE);
    expect(existsSync(join(env.home, ".zprofile"))).toBe(false);
  },
  INSTALL_MS + 10_000,
);

test(
  "a zsh user who installs twice gets one line",
  async () => {
    const version = "9.9.5";
    const env = machine(version, smallBinary(version));
    await install(env, version, { SHELL: "/usr/bin/zsh", DEVD_SKIP_PLUGIN: "1" });
    await install(env, version, { SHELL: "/usr/bin/zsh", DEVD_SKIP_PLUGIN: "1" });
    expect(profile(env.home).split(LINE).length - 1).toBe(1);
  },
  INSTALL_MS * 2 + 10_000,
);

test(
  "an unset SHELL falls back to .profile",
  async () => {
    const version = "9.9.4";
    const env = machine(version, smallBinary(version));
    const res = await install(env, version, { DEVD_SKIP_PLUGIN: "1" });
    expect(res.code).toBe(0);
    expect(readFileSync(join(env.home, ".profile"), "utf8")).toContain(LINE);
  },
  INSTALL_MS + 10_000,
);
