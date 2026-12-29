/** `devd tracker whoami` against a local server standing in for Linear. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { linearTrackerLogging } from "../../../src/trackers/linear.ts";
import { homeWith, run } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const states = { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" };
const linear = (key: string, app: object) => ({
  kind: "linear",
  workspace: "w",
  team: "MOX",
  api_key_env: key,
  app,
  states,
});
const APP = { client_id_env: "APP_ID", client_secret_env: "APP_SECRET" };

/** Loads the module inside the call, so a base without it fails by assertion, not by a load error. */
async function setLinearEndpoints(
  value: { tokenUrl: string; graphqlUrl?: string } | undefined,
): Promise<void> {
  const mod = await import("../../../src/trackers/app-token.ts").catch(() => null);
  expect(mod?.setLinearEndpointsForTests).toBeDefined();
  mod?.setLinearEndpointsForTests(value);
}

describe("devd tracker whoami", () => {
  let server: ReturnType<typeof Bun.serve>;
  let auths: (string | null)[];
  beforeEach(async () => {
    auths = [];
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        if (new URL(req.url).pathname === "/oauth/token")
          return Response.json({ access_token: "T1", expires_in: 2592000 });
        auths.push(req.headers.get("authorization"));
        return Response.json({ data: { viewer: { name: "Acmeco Agent" } } });
      },
    });
    await setLinearEndpoints({
      tokenUrl: `http://127.0.0.1:${server.port}/oauth/token`,
      graphqlUrl: `http://127.0.0.1:${server.port}/graphql`,
    });
  });
  afterEach(async () => {
    await setLinearEndpoints(undefined);
    server.stop(true);
  });

  test("prints the viewer name and the credential kind, never a value", async () => {
    const repo = tempDir();
    const home = homeWith({
      connections: { a: linear("A_KEY", APP) },
      projects: { p: { repo, connection: "a" } },
    });
    mkdirSync(join(home, ".devd"), { recursive: true });
    writeFileSync(join(home, ".devd", "poll.env"), "A_KEY=thekey\nAPP_ID=i\nAPP_SECRET=sss\n");
    const res = await run(["tracker", "whoami", "--project", "p"], {
      home,
      clock: new FakeClock(1_700_000_000_000),
      env: { DEVD_ROLE: "tl" },
      tracker: linearTrackerLogging(undefined, new FakeClock(1_700_000_000_000)),
    });
    expect(res.code).toBe(0);
    expect(res.out.trim()).toBe("Acmeco Agent  app");
    expect(auths).toEqual(["Bearer T1"]);
    expect(res.out + res.err).not.toMatch(/thekey|sss|T1/);
  });
});
