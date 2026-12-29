import { expect, test } from "bun:test";
import type { Config } from "../../../src/core/config.ts";
import { namedMachineFault } from "../../../src/sessions/spawn.ts";

const ssh = { host: "h", user: "u", key: "/k" };
const w1 = { slots: 1, ssh, repos: { p: ["/r/p"], q: ["/r/q"] } };
const machines: NonNullable<Config["machines"]> = {
  hq: { slots: 1 },
  w1,
  w2: { slots: 1, ssh, repos: { p: ["/r/p"] } },
  w3: { slots: 1, ssh, repos: { p: ["/r/p"] }, engineers: false },
};
const req = (machine: string, extra: Record<string, unknown> = {}) => ({
  machine,
  project: "p",
  ...extra,
});
const twoRepos = {
  repos: [
    { key: "p", path: "/r/p" },
    { key: "q", path: "/r/q" },
  ],
};

test("a machine that cannot take the Engineer is named with the reason", () => {
  expect(namedMachineFault(req("w9"), machines)).toBe("w9: not a machine in the config");
  expect(namedMachineFault(req("hq", { noHq: true }), machines)).toBe("hq: --no-hq excludes it");
  expect(namedMachineFault(req("hq"), { w1 })).toBe("hq: takes no Engineers");
  expect(namedMachineFault(req("ghost"), { w1 }, true)).toBe("ghost: not a machine in the config");
  expect(namedMachineFault(req("w3"), machines)).toBe("w3: takes no Engineers");
  const bare = { slots: 1, repos: { p: ["/r/p"] } };
  expect(namedMachineFault(req("w2", twoRepos), { w2: bare })).toBe("w2: no clone of repository q");
});

test("an eligible machine, or a spawn with no named machine, has no fault", () => {
  expect(namedMachineFault(req("w1", twoRepos), machines)).toBeNull();
  expect(namedMachineFault(req("w2"), machines)).toBeNull();
  expect(namedMachineFault(req("hq"), undefined)).toBeNull();
  // A verifier runs on HQ without a `machines.hq` entry.
  expect(namedMachineFault(req("hq"), { w1 }, true)).toBeNull();
  expect(
    namedMachineFault(req("hq", twoRepos), {
      hq: { slots: 1, engineers: true },
      ...{ w1 },
    }),
  ).toBeNull();
  expect(namedMachineFault({ project: "p" }, machines)).toBeNull();
  // An existing worktree keeps its own checks.
  expect(namedMachineFault(req("w9", { existingWorktree: "/r/p/wt" }), machines)).toBeNull();
});
