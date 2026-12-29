import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { placementOf } from "../../../src/sessions/spawn.ts";
import { fakeWorker } from "../../helpers/fake-worker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ssh = { host: "h", user: "u", key: "/k" };
const machines: Config["machines"] = {
  hq: { slots: 1, engineers: false },
  w1: { slots: 1, ssh, repos: { p1: ["/r/1"] } },
};

function place(req: Record<string, unknown>) {
  const opened = Store.open(join(tempDir(), "devd.db"), new FakeClock(5_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  const deps = { store: opened.value, machines, worker: fakeWorker([]) };
  return placementOf({ project: "p1", ...req }, deps, new Set(["hq", "w1"]));
}

describe("a verifier the tick placed on hq ignores the hq engineers flag", () => {
  test("verifier naming hq is placed on hq", () => {
    const res = place({ verifier: true, machine: "hq" });
    expect(res.ok && res.value).toEqual({ machine: "hq", repoPath: null });
  });

  test("an Engineer naming hq is refused", () => {
    expect(place({ machine: "hq" }).ok).toBe(false);
  });

  test("an Engineer with no machine goes to the worker", () => {
    const res = place({});
    expect(res.ok && res.value.machine).toBe("w1");
  });

  test("a verifier with no machine goes to the worker", () => {
    const res = place({ verifier: true });
    expect(res.ok && res.value.machine).toBe("w1");
  });
});
