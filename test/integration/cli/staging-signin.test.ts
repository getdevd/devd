import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type SigninIo, stagingSigninCommand } from "../../../src/cli/staging-signin.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok } from "../../../src/core/result.ts";
import { fakeStaging } from "../../helpers/fake-staging.ts";
import { depsFor, homeWith } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MARKER_HEADER = "MARKER-MARKER_HEADER-7f3a";
const TOKEN = "MARKER-TOKEN-91bc";
const LINK_KEY = "MARKER-LINK-44de";
const EMAIL = "agent+unit@example.test";

const stops: (() => void)[] = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

function rig(over: Partial<Parameters<typeof fakeStaging>[0]> = {}) {
  const fake2 = fakeStaging({ secret: MARKER_HEADER, token: TOKEN, linkKey: LINK_KEY, ...over });
  stops.push(fake2.stop);
  const link = fake2.link;
  const io: SigninIo = {
    fetch,
    secret: async () => ok(MARKER_HEADER),
    clock: new FakeClock(0),
    startChrome: async () => err("no chrome in this test"),
    which: () => null,
    env: {},
    stagingHost: () => true,
    api: fake2.origin,
    secretId: "signin-secret",
    storageKeys: { access: "acmeco_access_token", refresh: "acmeco_refresh_token" },
    bases: ["agent@example.test"],
    web: null,
  };
  return { fake: fake2, io, link };
}

/** The text of every file under the home: the event log and anything else the command wrote. */
function writtenText(home: string): string {
  return readdirSync(home, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => readFileSync(join(e.parentPath, e.name), "utf8"))
    .join("\n");
}

function run(args: string[], io: SigninIo) {
  const out: string[] = [];
  const errs: string[] = [];
  const home = tempDir();
  const deps = depsFor(
    { home, clock: new FakeClock(0) },
    (t) => out.push(t),
    (t) => errs.push(t),
  );
  return stagingSigninCommand(args, deps, io).then((code) => ({
    code,
    out: out.join(""),
    err: errs.join(""),
    written: writtenText(home),
  }));
}

describe("devd staging-signin", () => {
  test("signs in once and prints only email, is_guest and expiry", async () => {
    const { fake, io, link } = rig();
    const cdp = fake.origin;
    const res = await run(["--email", EMAIL, "--caller", "unit", "--cdp", cdp], io);
    expect(res.err).toBe("");
    expect(res.code).toBe(0);
    expect(res.out).toBe(
      "email: agent+t@example.test\nis_guest: false\nexpires_at: 2026-12-11T00:00:00Z\n",
    );
    expect(fake.seen.signins).toEqual([
      { secret: MARKER_HEADER, body: { email: EMAIL, caller: "unit" } },
    ]);
    expect(fake.seen.removed.sort()).toEqual(["acmeco_access_token", "acmeco_refresh_token"]);
    expect(fake.seen.navigated).toEqual([link]);
    expect(fake.seen.meAuth).toEqual([`Bearer ${TOKEN}`]);
    // The page lives in a memory-only context: nothing reaches the Chrome profile on disk.
    expect(fake.seen.contexts).toBe(1);
    expect(fake.seen.targetContexts).toEqual(["c1"]);
  });

  test("the secret, token and link appear in no output and no written file", async () => {
    const { fake, io } = rig();
    const res = await run(["--email", EMAIL, "--cdp", fake.origin], io);
    expect(res.err).toBe("");
    expect(res.code).toBe(0);
    for (const marker of [MARKER_HEADER, TOKEN, LINK_KEY])
      expect(res.out + res.err + res.written).not.toContain(marker);
  });

  async function failed(args: string[], io: SigninIo, step: string) {
    const res = await run(args, io);
    expect(res.code).toBe(1);
    expect(res.out).toBe("");
    expect(res.err).toContain(`failed at ${step}`);
    for (const marker of [MARKER_HEADER, TOKEN, LINK_KEY]) expect(res.err).not.toContain(marker);
    return res;
  }

  test("a non-200 sign-in fails at sign-in", async () => {
    const { fake, io } = rig({ signinStatus: 401 });
    await failed(["--email", EMAIL, "--cdp", fake.origin], io, "sign-in");
  });

  test("a guest answer fails at guest", async () => {
    const { fake, io } = rig({ guest: true });
    await failed(["--email", EMAIL, "--cdp", fake.origin], io, "guest");
  });

  test("a non-200 /auth/me fails at auth-me", async () => {
    const { fake, io } = rig({ meStatus: 500 });
    await failed(["--email", EMAIL, "--cdp", fake.origin], io, "auth-me");
  });

  test("a non-plus address is refused before any request", async () => {
    const { fake, io } = rig();
    await failed(["--email", "agent@example.test", "--cdp", fake.origin], io, "email");
    await failed(["--email", "someone+x@example.org", "--cdp", fake.origin], io, "email");
    expect(fake.seen.signins).toEqual([]);
  });

  test("a host that is not staging is refused before any request", async () => {
    const { fake, io } = rig();
    const prod = { ...io, stagingHost: (u: URL) => u.host === "api.staging.acmeco.ai" };
    await failed(["--email", EMAIL, "--cdp", fake.origin], prod, "host");
    expect(fake.seen.signins).toEqual([]);
  });

  test("the secret step fails with its step and no value", async () => {
    const { fake, io } = rig();
    await failed(
      ["--email", EMAIL, "--cdp", fake.origin],
      { ...io, secret: async () => err("Secret Manager answered HTTP 403") },
      "secret",
    );
  });

  test("--launch with no Chrome binary fails naming Chrome", async () => {
    const { io } = rig();
    const res = await failed(["--email", EMAIL, "--launch"], io, "chrome");
    expect(res.err).toContain("CHROME_BIN");
  });

  test("--launch starts the Chrome, signs in and prints its debugging URL", async () => {
    const { fake, io } = rig();
    const started: string[] = [];
    const res = await run(["--email", EMAIL, "--launch"], {
      ...io,
      env: { CHROME_BIN: "/opt/chrome" },
      startChrome: async (binary) => {
        started.push(binary);
        return ok({ url: fake.origin, stop: () => {} });
      },
    });
    expect(res.err).toBe("");
    expect(res.err).toBe("");
    expect(res.code).toBe(0);
    expect(started).toEqual(["/opt/chrome"]);
    expect(fake.seen.contexts).toBe(1);
    expect(fake.seen.targetContexts).toEqual(["c1"]);
    expect(res.out).toContain(`debugging_url: ${fake.origin}\n`);
    for (const marker of [MARKER_HEADER, TOKEN, LINK_KEY]) expect(res.out).not.toContain(marker);
  });

  test("a machine with no staging_signin config fails naming it", async () => {
    const out: string[] = [];
    const errs: string[] = [];
    const home = homeWith({ claude_model: "m", projects: {} });
    const deps = depsFor(
      { home, clock: new FakeClock(0) },
      (t) => out.push(t),
      (t) => errs.push(t),
    );
    const code = await stagingSigninCommand(["--email", EMAIL, "--launch"], deps);
    expect(code).toBe(1);
    expect(out).toEqual([]);
    expect(errs.join("")).toContain("staging_signin");
  });

  test("exactly one of --cdp and --launch is needed", async () => {
    const { io } = rig();
    expect((await run(["--email", EMAIL], io)).code).toBe(2);
    expect((await run(["--email", EMAIL, "--launch", "--cdp", "http://x"], io)).code).toBe(2);
  });
});
