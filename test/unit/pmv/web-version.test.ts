import { expect, test } from "bun:test";
import { type HttpGet, webVersion } from "../../../src/pmv/web-version.ts";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const URL = "https://s.example.test/version";
const serving =
  (body: string, status = 200): HttpGet =>
  async () => ({ status, body });

test("a 2xx body with the full sha or its first 12 characters is at the commit", async () => {
  expect(await webVersion(serving(`version: ${SHA}\n`), URL, SHA)).toEqual({
    kind: "at",
    url: URL,
  });
  expect(await webVersion(serving(`${SHA.slice(0, 12)}\n`, 204), URL, SHA)).toEqual({
    kind: "at",
    url: URL,
  });
});

test("a 2xx body with another commit is not at it, with the body's first line", async () => {
  expect(await webVersion(serving(`${"f".repeat(40)}\nbuilt\n`), URL, SHA)).toEqual({
    kind: "not-at",
    url: URL,
    line: "f".repeat(40),
  });
});

test("a non-2xx status or a failed request is unknown, never not-at", async () => {
  expect(await webVersion(serving(SHA, 500), URL, SHA)).toEqual({
    kind: "unknown",
    url: URL,
    why: "status 500",
  });
  const refused: HttpGet = async () => {
    throw new Error("connect ECONNREFUSED 127.0.0.1:9\nmore");
  };
  expect(await webVersion(refused, URL, SHA)).toEqual({
    kind: "unknown",
    url: URL,
    why: "connect ECONNREFUSED 127.0.0.1:9",
  });
});
