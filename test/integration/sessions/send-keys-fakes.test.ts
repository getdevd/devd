import { describe, expect, test } from "bun:test";
import type { SessionRef } from "../../../src/sessions/runner.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";

const ID = "5d0e8f3a-1b2c-4d5e-8f90-a1b2c3d4e5f6";
const T = '-n it\'s "a" $HOME `x` é ✓ 日本';

const ref: SessionRef = {
  sessionId: ID,
  name: "eng:A-1",
  runtime: "claude",
  handle: `devd-session-${ID}`,
};

const fake = () =>
  new FakeSessionRunner(() => {
    throw new Error("no devd");
  });

describe("the test runners' sendKeys", () => {
  test("the stub runner fails every call", async () => {
    const stub = new StubRunner();
    expect(stub.sendKeys).toBeDefined();
    const res = await stub.sendKeys();
    expect(res.ok ? null : res.error.kind).toBe("keys-failed");
  });

  test("the fake runner records the calls in order", async () => {
    const f = fake();
    expect(f.sendKeys).toBeDefined();
    expect((await f.sendKeys(ref, { text: T })).ok).toBe(true);
    expect((await f.sendKeys(ref, "Enter")).ok).toBe(true);
    expect(f.keysCalls).toEqual([{ text: T }, "Enter"]);
  });

  test("set to fail the text call, it fails that call and passes the Enter call", async () => {
    const f = fake();
    expect(f.sendKeys).toBeDefined();
    f.failKeys = "text";
    const text = await f.sendKeys(ref, { text: T });
    expect(text.ok ? null : text.error.kind).toBe("keys-failed");
    expect((await f.sendKeys(ref, "Enter")).ok).toBe(true);
  });

  test("set to fail the Enter call, it passes the text call and fails the Enter call", async () => {
    const f = fake();
    expect(f.sendKeys).toBeDefined();
    f.failKeys = "enter";
    expect((await f.sendKeys(ref, { text: T })).ok).toBe(true);
    const enter = await f.sendKeys(ref, "Enter");
    expect(enter.ok ? null : enter.error.kind).toBe("keys-failed");
  });
});
