/** The owner values of the two staging commands come from config.json; an unset key is named. */
import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { stagingLogsCommand } from "../../../src/cli/staging-logs.ts";
import { stagingSigninCommand } from "../../../src/cli/staging-signin.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { depsFor, homeWith } from "../../helpers/hq-world.ts";

const EMAIL = "agent+unit@example.test";
const POST = "57282282-b21b-4fea-8ca1-336849a05bdc";
const SIGNIN = {
  secret_project: "proj-secret",
  bases: ["agent@example.test"],
  api: "https://api.example.test",
  secret_id: "my-secret-id",
  storage_keys: { access: "sess_access", refresh: "sess_refresh" },
};
const BASE = { claude_model: "m", projects: {} };

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Replaces the global fetch; `answer` gives the reply for each URL and every URL is recorded. */
function replaceFetch(
  answer: (url: string) => Response = () => new Response("no", { status: 500 }),
) {
  const urls: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0]) => {
      const url = input instanceof Request ? input.url : input.toString();
      urls.push(url);
      return answer(url);
    },
    { preconnect: realFetch.preconnect },
  );
  return urls;
}
const recordFetch = () => replaceFetch();

async function signin(config: object, args: string[] = ["--email", EMAIL, "--cdp", "http://x"]) {
  const errs: string[] = [];
  const home = homeWith(config);
  const deps = depsFor(
    { home, clock: new FakeClock(0), env: { GCE_METADATA_HOST: "md.test" } },
    () => {},
    (t) => errs.push(t),
  );
  const code = await stagingSigninCommand(args, deps);
  return { code, err: errs.join("") };
}

async function logs(config: object) {
  const errs: string[] = [];
  const home = homeWith(config);
  const deps = {
    clock: new FakeClock(Date.parse("2026-12-10T12:00:00Z")),
    env: { HOME: home },
    out: () => {},
    err: (t: string) => errs.push(t),
  };
  const queries: { project: string; service: string }[] = [];
  const code = await stagingLogsCommand(["--post", POST], deps, async (q) => {
    queries.push({ project: q.project, service: q.service });
    return ok([]);
  });
  return { code, err: errs.join(""), queries };
}

describe("staging_signin keys", () => {
  const without = (key: string) => {
    const rest: Record<string, unknown> = { ...SIGNIN };
    delete rest[key];
    return { ...BASE, staging_signin: rest };
  };

  const keys: [string, string][] = [
    ["api", "staging_signin.api"],
    ["secret_id", "staging_signin.secret_id"],
    ["storage_keys", "staging_signin.storage_keys"],
  ];
  for (const [key, first] of keys) {
    test(`an unset ${key} is named and no network call is made`, async () => {
      const urls = recordFetch();
      const r = await signin(without(key));
      expect(r.code).toBe(1);
      expect(r.err).toContain(`devd staging-signin: set ${first} in config.json`);
      expect(urls).toEqual([]);
    });
  }

  test("with only secret_project and bases the config loads and the first missing key is api", async () => {
    const urls = recordFetch();
    const config = { ...BASE, staging_signin: { secret_project: "p", bases: ["a@example.test"] } };
    const home = homeWith(config);
    expect(loadConfig(join(home, ".devd", "config.json")).ok).toBe(true);
    const r = await signin(config);
    expect(r.err).toContain("set staging_signin.api in config.json");
    expect(urls).toEqual([]);
  });

  test("the set secret id and project are read, and the sign-in goes to the set API", async () => {
    const urls = replaceFetch((url) => {
      if (url.includes("/token"))
        return new Response(JSON.stringify({ access_token: "t" }), { status: 200 });
      if (url.includes("secretmanager"))
        return new Response(
          JSON.stringify({ payload: { data: Buffer.from("s").toString("base64") } }),
          { status: 200 },
        );
      return new Response("no", { status: 500 });
    });
    const r = await signin({ ...BASE, staging_signin: SIGNIN });
    expect(r.code).toBe(1);
    expect(urls.some((u) => u.includes("/projects/proj-secret/secrets/my-secret-id/"))).toBe(true);
    expect(urls.some((u) => u.startsWith("https://api.example.test/"))).toBe(true);
  });
});

describe("staging_logs keys", () => {
  test("an unset staging_logs names the project first and queries nothing", async () => {
    const r = await logs(BASE);
    expect(r.code).toBe(1);
    expect(r.err).toContain("set staging_logs.project in config.json");
    expect(r.queries).toEqual([]);
  });

  test("a project with no services names the services and queries nothing", async () => {
    const r = await logs({ ...BASE, staging_logs: { project: "proj-a" } });
    expect(r.code).toBe(1);
    expect(r.err).toContain("set staging_logs.services in config.json");
    expect(r.queries).toEqual([]);
  });

  test("an empty services list is refused by the config", () => {
    const home = homeWith({ ...BASE, staging_logs: { project: "p", services: [] } });
    expect(loadConfig(join(home, ".devd", "config.json")).ok).toBe(false);
  });

  test("only the set services are queried, in the set project", async () => {
    const r = await logs({
      ...BASE,
      staging_logs: { project: "proj-a", services: ["svc-one", "svc-two"] },
    });
    expect(r.code).toBe(0);
    expect(r.queries).toEqual([
      { project: "proj-a", service: "svc-one" },
      { project: "proj-a", service: "svc-two" },
    ]);
  });

  test("an entry with only a text payload is listed", async () => {
    replaceFetch((url) =>
      url.includes("entries:list")
        ? Response.json({
            entries: [{ timestamp: "2026-12-10T11:59:00Z", textPayload: `GET /posts/${POST} 404` }],
          })
        : Response.json({ access_token: "t" }),
    );
    const lines: string[] = [];
    const deps = {
      clock: new FakeClock(Date.parse("2026-12-10T12:00:00Z")),
      env: { HOME: homeWith({ ...BASE }), GCE_METADATA_HOST: "md.test" },
      out: (t: string) => lines.push(t),
      err: () => {},
    };
    const scope = { project: "proj-a", services: ["svc-one"] };
    const code = await stagingLogsCommand(["--post", POST], deps, undefined, scope);
    expect(code).toBe(0);
    expect(lines.join("")).toContain(`svc-one DEFAULT GET /posts/${POST} 404`);
  });
});
