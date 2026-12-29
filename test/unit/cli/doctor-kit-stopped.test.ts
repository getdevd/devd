/** `devd doctor` runs a kit's checks on no machine that is recorded stopped. */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { doctorCommand } from "../../../src/cli/doctor.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { ProviderConfig } from "../../../src/core/config.ts";
import { kitPath } from "../../../src/core/kit.ts";
import { Store } from "../../../src/core/store.ts";
import { fakeProviders } from "../../helpers/fake-provider.ts";
import { fakeTransport, ran } from "../../helpers/fake-transport.ts";
import { writeClaudePlugins } from "../../helpers/plugin.ts";
import { fakeProbe, TEST_VERSION, whichAll } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

const provider = (instance: string): ProviderConfig => ({
  kind: "gce",
  project: "p",
  zone: "z",
  instance,
  account: "a@b.c",
  tailscale: true,
});

test("a kit check probes HQ and skips a machine recorded stopped", async () => {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeClaudePlugins(home);
  const config = {
    connections: {},
    projects: { p: { repo: "/nonexistent", kit: "k" } },
    machines: {
      hq: { slots: 4, provider: provider("hqvm") },
      vm: {
        slots: 1,
        ssh: { host: "vm.tail.net", user: "dev", key: "/keys/id" },
        provider: provider("vm1"),
      },
    },
  };
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const env = { HOME: home, PATH: "/usr/bin" };
  mkdirSync(join(home, ".devd", "kits"), { recursive: true });
  writeFileSync(
    kitPath(env, "k"),
    JSON.stringify({
      environment: "e",
      resources: [{ name: "BAD", aliases: [], check: "false", use: "u", cap: "no spend" }],
    }),
  );
  const s = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1));
  if (!s.ok) throw new Error("store");
  s.value.setMachinePower({ machine: "vm", state: "stopped", changed_at: 1, idle_polls: 0 });
  s.value.close();
  let out = "";
  const transport = fakeTransport([]);
  const never = (what: string) => () => {
    throw new Error(`no ${what}`);
  };
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env,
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
    probe: fakeProbe(),
    version: TEST_VERSION,
    transport,
    providers: fakeProviders({ vm1: "stopped" }).factory,
    exec: async (req) => (req.cmd === "tailscale" ? ran(0, JSON.stringify({ Peer: {} })) : ran(1)),
  };
  await doctorCommand([], deps);
  expect(out).toContain("FAIL kit k: BAD not reachable on hq");
  expect(out).not.toContain("not reachable on vm");
  expect(transport.calls).toEqual([]);
});
