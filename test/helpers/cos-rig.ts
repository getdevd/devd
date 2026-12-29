import { join } from "node:path";
import { FakeClock } from "../../src/core/clock.ts";
import { type Config, loadConfig } from "../../src/core/config.ts";
import { ok } from "../../src/core/result.ts";
import { Store } from "../../src/core/store.ts";
import { chiefOfStaffPass } from "../../src/poll/cos-loop.ts";
import type { LifecycleDeps } from "../../src/sessions/lifecycle.ts";
import type { SessionRef, SessionSpec } from "../../src/sessions/runner.ts";
import { homeWith } from "./hq-world.ts";
import { StubRunner } from "./stub-runner.ts";
import { tempDir } from "./tmp.ts";

export const T0 = 1_800_000_000_000;

/** A devd home with the operator split on, a store, a fake pane and a virtual clock. */
export function cosRig(config: object = {}) {
  const home = homeWith({ operator: { enabled: true }, ...config });
  const clock = new FakeClock(T0);
  const opened = Store.open(join(home, ".devd/devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.setOperatorOn(true);
  /** Every line the fake pane received, with the virtual time. */
  const typed: { at: number; to: string; text: string }[] = [];
  /** The specs of every session the fake runner started again. */
  const resumed: SessionSpec[] = [];
  class Runner extends StubRunner {
    override async resume(ref: SessionRef, spec?: SessionSpec) {
      if (spec !== undefined) resumed.push(spec);
      this.status_.set(ref.sessionId, "running");
      return ok(undefined);
    }
  }
  /** While `on` is true the fake pane refuses every line, as a busy pane does. */
  const refuse: { on: boolean; only: string | null; reason: string } = {
    on: false,
    only: null,
    reason: "pane busy",
  };
  const runner = new Runner();
  runner.activity = async () => ok({ quiet_s: 1, tool_running: true });
  const life: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: { hq: { slots: 4 } },
    clock,
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
    waitsDir: tempDir(),
    ensure: async () => ({ ok: true, value: undefined }),
    typeInto: async (row, text) => {
      if (refuse.on || refuse.only === text) return refuse.reason;
      typed.push({ at: clock.now(), to: row.name, text });
      return null;
    },
  };
  const readConfig = (): Config => {
    const loaded = loadConfig(join(home, ".devd/config.json"));
    if (!loaded.ok) throw new Error("config");
    return loaded.value;
  };
  const pass = (trackerOk = true) =>
    chiefOfStaffPass({
      store,
      clock,
      home: join(home, ".devd"),
      env: {},
      readConfig,
      life,
      trackerOk,
    });
  const addEm = (status: "running" | "gone" = "running", autoResumes = 0) => {
    store.insertSession({
      session_id: "s-em",
      name: "em",
      role: "em",
      card_id: null,
      project: null,
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: tempDir(),
      status,
      started_at: T0 - 1000,
    });
    if (status === "running") store.setIdleSince("s-em", T0 - 500);
    for (let n = 0; n < autoResumes; n++) store.recordAutoResume("s-em", "crash");
  };
  return {
    home,
    dot: join(home, ".devd"),
    clock,
    store,
    typed,
    refuse,
    life,
    runner,
    resumed,
    pass,
    addEm,
    readConfig,
  };
}
