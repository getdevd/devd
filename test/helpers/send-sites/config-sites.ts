/** The send sites of `devd config set`: its notice goes to the owner, the EM, or is a record. */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { homeWith, run } from "../hq-world.ts";
import { tempDir } from "../tmp.ts";
import { addSession, NOW, type Ran, type Row, type Site } from "./kit.ts";

const SECRET = "test-secret";

/** Runs `devd config set <args>` as a session of `role`, and returns the store the command wrote. */
async function setAs(role: "em" | "tl" | "operator", args: readonly string[]): Promise<Ran> {
  const clock = new FakeClock(NOW);
  const repo = tempDir();
  const home = homeWith({ projects: { devd: { repo } } });
  mkdirSync(join(home, ".devd", "locks"));
  const path = join(home, ".devd", "devd.db");
  const opened = Store.open(path, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  addSession(store, {
    n: 7,
    name: role === "tl" ? "tl:devd" : role,
    role,
    project: role === "tl" ? "devd" : null,
  });
  store.setSessionSecretHash("00000000-0000-4000-8000-000000000007", hashSessionSecret(SECRET));
  const after = store.maxMessageId();
  const res = await run(["config", "set", ...args], {
    home,
    clock,
    env: {
      DEVD_ROLE: role,
      DEVD_SESSION_ID: "00000000-0000-4000-8000-000000000007",
      DEVD_SESSION_SECRET: SECRET,
    },
  });
  if (res.code !== 0) throw new Error(`config set failed: ${res.err}`);
  return { store, after };
}

const row = (kind: string, to: string, state: Row["state"] = "pending"): Row[] => [
  { kind, to, state },
];

export const CONFIG_SITES: Site[] = [
  {
    id: "cli/config.ts:announce:config-changed",
    rows: row("config-changed", "em"),
    run: () => setAs("em", ["tick.interval_seconds", "60"]),
  },
  {
    id: "cli/config.ts:recordChange:config-recorded",
    rows: row("config-recorded", "00000000-0000-4000-8000-000000000007", "record"),
    run: () => setAs("tl", ["projects.devd.repo", "/somewhere"]),
  },
];
