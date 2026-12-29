import { beforeAll, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { CHILD_START_HEADROOM_MS } from "../../helpers/budget.ts";
import { buildHostBinary, exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

let binary = "";
// buildHostBinary only reads the path of the binary the gate built, so setup takes no
// compile time. Five devd children of 10 s each = 50 s plus setup, within the 130 s
// manifest budget. A deadline the test never reaches still counts.
const SETUP_MS = 5_000;
const CHILD_MS = CHILD_START_HEADROOM_MS;
const CHILDREN = 5;

beforeAll(async () => {
  binary = await buildHostBinary();
}, SETUP_MS);

const EM = "00000000-0000-4000-8000-0000000000e1";
const TL = "00000000-0000-4000-8000-0000000000a1";

const session = (over: Partial<NewSession>): NewSession => ({
  session_id: EM,
  name: "em",
  role: "em",
  card_id: null,
  project: null,
  machine: "hq",
  runtime: "fake",
  handle: EM,
  cwd: "/w",
  status: "running",
  started_at: 1,
  ...over,
});

test(
  "the built devd drops a repeated ask after its answer and gives the asker the answer again",
  async () => {
    const home = lastingTempDir("devd-repeat-ask-", () => {});
    mkdirSync(join(home, ".devd"));
    writeFileSync(
      join(home, ".devd", "config.json"),
      JSON.stringify({ connections: {}, projects: {} }),
    );
    const dbPath = join(home, ".devd", "devd.db");
    const opened = Store.open(dbPath, new FakeClock(1));
    if (!opened.ok) throw new Error(opened.error.kind);
    opened.value.insertSession(session({}));
    opened.value.insertSession(
      session({ session_id: TL, name: "tl:P", role: "tl", project: "P", handle: TL }),
    );
    opened.value.close();

    const devd = async (as: string, ...args: string[]) => {
      const res = await exec({
        cmd: binary,
        args,
        purpose: `test: devd ${args[0]}`,
        timeoutMs: CHILD_MS,
        env: childEnv(home, { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: as }),
      });
      if (res.timedOut) throw new Error(`child hung: devd ${args.join(" ")}`);
      return res;
    };
    const inbox = async (as: string) => {
      const res = await devd(as, "inbox", "--json");
      expect(res.exitCode).toBe(0);
      const parsed: { messages: { id: number; text: string; reply_to: number | null }[] } =
        JSON.parse(res.stdout);
      return parsed.messages;
    };

    expect((await devd(TL, "ask", "em", "which branch?")).exitCode).toBe(0);
    expect((await devd(EM, "answer", "1", "main")).exitCode).toBe(0);
    expect((await devd(TL, "ask", "em", "which branch?")).exitCode).toBe(0);

    const target = (await inbox(EM)).filter((m) => m.reply_to === null).map((m) => m.id);
    expect(target).toEqual([]);
    const sender = await inbox(TL);
    expect(sender.map((m) => [m.text, m.reply_to])).toEqual([
      ["main", 1],
      ["main", 3],
    ]);
  },
  SETUP_MS + CHILDREN * CHILD_MS + 10_000,
);
