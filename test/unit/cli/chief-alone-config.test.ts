/** `devd config set chief_of_staff.alone`, and the role text it selects for `em`. */
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import chief from "../../../roles/chief-of-staff.md" with { type: "text" };
import chiefAlone from "../../../roles/chief-of-staff-alone.md" with { type: "text" };
import { FakeClock } from "../../../src/core/clock.ts";
import { writeRolePrompt } from "../../../src/sessions/roles.ts";
import { homeWith, run } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const clock = new FakeClock(1_700_000_000_000);
const MACHINES = {
  a: { slots: 2, ssh: { host: "h", user: "u", key: "/k" }, repos: { p: ["/a"] } },
};

function world(config: object) {
  const home = homeWith({ projects: { devd: { repo: tempDir() } }, ...config });
  mkdirSync(join(home, ".devd", "locks"));
  return { home, file: join(home, ".devd", "config.json") };
}
const set = (w: ReturnType<typeof world>, value: string) =>
  run(["config", "set", "chief_of_staff.alone", value], {
    home: w.home,
    clock,
    env: { DEVD_ROLE: "tl" },
  });
const promptFor = (w: ReturnType<typeof world>) =>
  readFileSync(
    writeRolePrompt(join(w.home, ".devd", "roles"), "em", undefined, "engineer", true),
    "utf8",
  );

test("the key is written while operator.enabled is true", async () => {
  const w = world({ operator: { enabled: true }, machines: MACHINES });
  const r = await set(w, "true");
  expect(r.code).toBe(0);
  expect(JSON.parse(readFileSync(w.file, "utf8")).chief_of_staff.alone).toBe(true);
});

test("true is refused while operator.enabled is not true, and the file stays", async () => {
  for (const config of [
    { machines: MACHINES },
    { operator: { enabled: false }, machines: MACHINES },
  ]) {
    const w = world(config);
    const before = readFileSync(w.file, "utf8");
    const r = await set(w, "true");
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("operator.enabled");
    expect(readFileSync(w.file, "utf8")).toBe(before);
  }
});

test("false is accepted and a value that is not a boolean is refused", async () => {
  const w = world({ machines: MACHINES });
  expect((await set(w, "false")).code).toBe(0);
  expect((await set(w, '"yes"')).code).not.toBe(0);
});

test("with the key true and machines, em gets the text of the chief of staff alone", () => {
  const w = world({
    operator: { enabled: true },
    machines: MACHINES,
    chief_of_staff: { alone: true },
  });
  const text = promptFor(w);
  expect(text).toContain(chiefAlone.split("\n")[0] ?? "");
  expect(text).not.toContain("devd tell ops");
  expect(text).not.toContain(chief.split("\n")[0] ?? "");
  expect(chiefAlone.split("\n")[0]).not.toContain("one-machine");
});

test("without the key and with machines, em gets the text that names the operator", () => {
  const w = world({ operator: { enabled: true }, machines: MACHINES });
  const text = promptFor(w);
  expect(text).toContain(chief.split("\n")[0] ?? "");
  expect(text).toContain("devd tell ops");
});
