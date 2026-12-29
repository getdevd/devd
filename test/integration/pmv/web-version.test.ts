import { afterAll, expect, test } from "bun:test";
import { fetchGet, webVersion } from "../../../src/pmv/web-version.ts";

/** The real GET against a local server: the body, the status and a closed port. */
const SHA = "0123456789abcdef0123456789abcdef01234567";
const server: Bun.Server<undefined> = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(req): Response {
    const path = new URL(req.url).pathname;
    if (path === "/full") return new Response(`version: ${SHA}\n`);
    if (path === "/short") return new Response(`${SHA.slice(0, 12)}\n`);
    if (path === "/other") return new Response(`${"f".repeat(40)}\nbuilt\n`);
    if (path === "/moved") return Response.redirect(`http://127.0.0.1:${server.port}/full`, 302);
    return new Response("boom", { status: 500 });
  },
});
afterAll(() => server.stop(true));
const at = (path: string) => `http://127.0.0.1:${server.port}${path}`;

test("the real GET reads the body and the status of a version URL", async () => {
  expect(await webVersion(fetchGet, at("/full"), SHA)).toEqual({ kind: "at", url: at("/full") });
  expect(await webVersion(fetchGet, at("/short"), SHA)).toEqual({ kind: "at", url: at("/short") });
  expect(await webVersion(fetchGet, at("/other"), SHA)).toEqual({
    kind: "not-at",
    url: at("/other"),
    line: "f".repeat(40),
  });
  expect(await webVersion(fetchGet, at("/fail"), SHA)).toEqual({
    kind: "unknown",
    url: at("/fail"),
    why: "status 500",
  });
  // A redirect is not followed: it is a status, not a body.
  expect(await webVersion(fetchGet, at("/moved"), SHA)).toEqual({
    kind: "unknown",
    url: at("/moved"),
    why: "status 302",
  });
});

test("a closed port is unknown, never not-at", async () => {
  const closed = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  const url = `http://127.0.0.1:${closed.port}/version`;
  closed.stop(true);
  const fact = await webVersion(fetchGet, url, SHA);
  expect(fact.kind).toBe("unknown");
});
