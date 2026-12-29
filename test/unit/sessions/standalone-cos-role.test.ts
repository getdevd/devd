/** Which role text the session at em gets: one choice in roles.ts, on every path that writes it. */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import chief from "../../../roles/chief-of-staff.md" with { type: "text" };
import chiefAlone from "../../../roles/chief-of-staff-alone.md" with { type: "text" };
import em from "../../../roles/em.md" with { type: "text" };
import { restartChiefOfStaff, resumeSession } from "../../../src/sessions/lifecycle.ts";
import { writeRolePrompt } from "../../../src/sessions/roles.ts";
import { cosRig } from "../../helpers/cos-rig.ts";

const FIRST_ALONE = chiefAlone.split("\n")[0] ?? "";
const FIRST_SPLIT = chief.split("\n")[0] ?? "";
const FIRST_EM = em.split("\n")[0] ?? "";
const MACHINES = {
  a: { slots: 2, ssh: { host: "h", user: "u", key: "/k" }, repos: { p: ["/a"] } },
};

type Kind = "alone" | "split" | "em";

function check(text: string, kind: Kind): void {
  expect(text).toContain({ alone: FIRST_ALONE, split: FIRST_SPLIT, em: FIRST_EM }[kind]);
  if (kind === "alone") expect(text).not.toContain("devd tell ops");
  if (kind === "split") expect(text).toContain("devd tell ops");
}

const CASES: [string, object, boolean, Kind][] = [
  ["standalone, split on", {}, true, "alone"],
  ["with machines, split on", { machines: MACHINES }, true, "split"],
  ["standalone, split off", { operator: { enabled: false } }, false, "em"],
  ["with machines, split off", { machines: MACHINES, operator: { enabled: false } }, false, "em"],
];

for (const [name, config, on, kind] of CASES) {
  test(`${name}: the first start, the poll restart and both resumes write the ${kind} text`, async () => {
    const r = cosRig(config);
    r.store.setOperatorOn(on);
    const rolesDir = join(r.dot, "roles");
    // The first start (`spawn.ts`) writes the file with exactly this call.
    check(readFileSync(writeRolePrompt(rolesDir, "em", undefined, "engineer", on), "utf8"), kind);

    const life = { ...r.life, rolesDir };
    r.addEm("gone");
    const row = r.store.newestSessionNamed("em");
    if (row === null) throw new Error("no row");
    // The restart by the poll and the crash recovery share one site (`restartWithSlot`).
    const restarted = await restartChiefOfStaff(row, "go", life, {});
    expect(restarted.resumed).toBe(true);
    check(readFileSync(r.resumed.at(-1)?.rolePromptFile ?? "", "utf8"), kind);

    // The resume that delivers a message (`launch`).
    new Database(`${r.dot}/devd.db`).run(
      "UPDATE sessions SET status = 'gone' WHERE session_id = 's-em'",
    );
    const again = await resumeSession({ session: "em", message: "hi", env: {} }, life);
    expect(again.ok).toBe(true);
    check(readFileSync(r.resumed.at(-1)?.rolePromptFile ?? "", "utf8"), kind);
  });
}
