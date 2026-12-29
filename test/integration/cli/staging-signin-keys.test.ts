/** The two session storage keys of config.json are the ones the sign-in clears and waits for. */
import { afterEach, describe, expect, test } from "bun:test";
import { type SigninIo, stagingSigninCommand } from "../../../src/cli/staging-signin.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok } from "../../../src/core/result.ts";
import { fakeStaging } from "../../helpers/fake-staging.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const EMAIL = "agent+unit@example.test";
const KEYS = { access: "sess_access", refresh: "sess_refresh" };

const stops: (() => void)[] = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

/** Runs the command against a fake whose page stores the session under sess_access. */
async function run(storageKeys: { access: string; refresh: string }) {
  const fake = fakeStaging({
    secret: "s",
    token: "t",
    linkKey: "k",
    keys: [KEYS.access, KEYS.refresh],
  });
  stops.push(fake.stop);
  const io: SigninIo = {
    fetch,
    secret: async () => ok("s"),
    clock: new FakeClock(0),
    startChrome: async () => err("none"),
    which: () => null,
    env: {},
    stagingHost: () => true,
    api: fake.origin,
    secretId: "my-secret-id",
    storageKeys,
    bases: ["agent@example.test"],
    web: null,
  };
  const errs: string[] = [];
  const deps = depsFor(
    { home: tempDir(), clock: new FakeClock(0) },
    () => {},
    (t: string) => errs.push(t),
  );
  const code = await stagingSigninCommand(["--email", EMAIL, "--cdp", fake.origin], deps, io);
  return { code, err: errs.join(""), removed: fake.seen.removed };
}

describe("staging_signin storage keys", () => {
  test("the set storage keys are the ones the session clears and waits for", async () => {
    const r = await run(KEYS);
    expect(r.code).toBe(0);
    expect(r.removed.sort()).toEqual(["sess_access", "sess_refresh"]);
  });

  test("a session stored under another key is not the one the command waits for", async () => {
    const r = await run({ access: "other_access", refresh: KEYS.refresh });
    expect(r.code).toBe(1);
    expect(r.err).toContain("the app did not leave /auth/magic with a session");
  });
});
