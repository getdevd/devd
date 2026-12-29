/** Two devd homes on one machine never launch a start unit under the same systemd name. */
import { expect, test } from "bun:test";
import { launchStart } from "../../../src/tick/start-unit.ts";
import { tempDir } from "../../helpers/tmp.ts";

const key = { role: "engineer", verifier: false, id: "A-1", project: "p", card: "A-1" };

test("the same card in two homes is launched as two different units", () => {
  const names: string[] = [];
  const units = {
    platform: "linux",
    launch: (r: { unit: string }) => {
      names.push(r.unit);
      return true;
    },
    active: (): "live" => "live",
  };
  for (const home of [tempDir(), tempDir()])
    expect(
      launchStart({ units, env: { DEVD_HOME: home }, exe: ["devd"] }, key, ["spawn"], home, 0),
    ).toBe(true);
  expect(names).toHaveLength(2);
  expect(names[0]).toContain("A-1");
  expect(names[0]).not.toEqual(names[1]);
});
