import { describe, expect, test } from "bun:test";
import { err } from "../../../src/core/result.ts";
import { checkDevdOnPath } from "../../../src/remote/checks.ts";
import { type Canned, fakeTransport, ran } from "../../helpers/fake-transport.ts";

const SSH = { host: "vm.tail.net", user: "dev", key: "/keys/id" };

function check(version: Canned["result"], expected = "0.8.14") {
  const transport = fakeTransport([
    { machine: "m", argv: ["command", "-v", "devd"], result: ran(0, "/usr/local/bin/devd\n") },
    { machine: "m", argv: ["devd", "--version"], result: version },
  ]);
  return checkDevdOnPath(transport, "m", SSH, "m", expected);
}

describe("checkDevdOnPath", () => {
  test("another version is a mismatch that names the path and the symlink fix", async () => {
    const res = await check(ran(0, "0.8.13\n"));
    expect(res.ok).toBe(false);
    expect(res.result).toBe("devd-version-mismatch");
    expect(res.fix).toContain("/usr/local/bin/devd");
    expect(res.fix).toContain('ln -sfn "$HOME/.devd/bin/0.8.14/devd"');
  });

  test("the same version is ok", async () => {
    expect(await check(ran(0, "0.8.14\n"))).toEqual({ ok: true, result: "ok", fix: null });
  });

  const cases: [string, Canned["result"]][] = [
    ["fails", ran(1)],
    ["prints nothing", ran(0)],
    ["prints only whitespace", ran(0, " \n")],
    ["times out in the transport", err({ kind: "timeout", timeoutMs: 1 })],
  ];
  for (const [label, answer] of cases) {
    test(`a devd --version that ${label} is unreadable`, async () => {
      const res = await check(answer);
      expect(res.ok).toBe(false);
      expect(res.result).toBe("devd-version-unreadable");
      expect(res.fix).toContain("scripts/install.sh 0.8.14");
    });
  }

  test("no devd on the PATH keeps devd-not-on-path and makes no second call", async () => {
    const transport = fakeTransport([
      { machine: "m", argv: ["command", "-v", "devd"], result: ran(1) },
    ]);
    const res = await checkDevdOnPath(transport, "m", SSH, "m", "0.8.14");
    expect(res.result).toBe("devd-not-on-path");
    expect(transport.calls).toHaveLength(1);
  });
});
