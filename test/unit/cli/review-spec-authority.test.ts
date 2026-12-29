import { expect, test } from "bun:test";
import { readCriteria } from "../../../src/core/card-criteria.ts";

// Loaded here so a base without the gate fails each test by assertion, not by a load error.
const gate = await import("../../../src/cli/review-spec-authority.ts").catch(() => null);

const loaded = await import("../../fixtures/review-spec/authority-criteria.json").catch(() => null);
type Item = { id: string; line: string };

const NONE: {
  criteria: Item[];
  scratch: Item;
  readOnly: Item;
  files: Record<string, string>;
  scratchFiles: Record<string, string>;
} = {
  criteria: [],
  scratch: { id: "", line: "" },
  readOnly: { id: "", line: "" },
  files: {},
  scratchFiles: {},
};
const fixture = loaded?.default ?? NONE;

function criterion(i: number): Item {
  expect(loaded).not.toBeNull();
  const c = fixture.criteria[i];
  if (c === undefined) throw new Error(`no fixture criterion ${i}`);
  return c;
}

async function found(item: Item, files: Record<string, string>) {
  const read = readCriteria(`## Acceptance criteria\n\n${item.line.replace(/^C\d+/, "C1")}\n`);
  if (!read.ok) throw new Error(read.error.problem);
  expect(gate?.authorityFindings).toBeDefined();
  return (gate?.authorityFindings ?? (async () => []))(read.value, () => (p) => files[p] ?? null);
}

test("a script that spawns a verifier or sets config is refused with the scratch-home rewrite", async () => {
  for (const item of fixture.criteria) {
    const [f, ...rest] = await found(item, fixture.files);
    expect(rest).toEqual([]);
    expect(f).toContain("[high]");
    expect(f).toContain("scratch devd home");
  }
  expect(await found(criterion(0), fixture.files)).toEqual([
    expect.stringContaining("`devd spawn verifier`"),
  ]);
  expect(await found(criterion(2), fixture.files)).toEqual([
    expect.stringContaining("`devd config set`"),
  ]);
});

test("a scratch DEVD_HOME and a read-only script get no finding", async () => {
  const files = { ...fixture.files, ...fixture.scratchFiles };
  expect(await found(fixture.scratch, files)).toEqual([]);
  expect(await found(fixture.readOnly, fixture.files)).toEqual([]);
});

test("a criterion of another actor or kind is not read", async () => {
  const line = fixture.criteria[0]?.line.replace("actor: verifier", "actor: tick") ?? "";
  expect(await found({ id: "x", line }, fixture.files)).toEqual([]);
});

test("a scratch home set after the command, or no DEVD_ROLE for config set, is still refused", async () => {
  const late = {
    "scripts/verifier-start-check.ts":
      "await $`devd spawn verifier --card X`;\nprocess.env.DEVD_HOME = mkdtempSync('h-');\n",
    "scripts/start-order-hq-setup.ts":
      "process.env.DEVD_HOME = mkdtempSync('h-');\nawait $`devd config set a 1`;\n",
  };
  expect(await found(criterion(0), { ...fixture.files, ...late })).toHaveLength(1);
  expect(await found(criterion(2), { ...fixture.files, ...late })).toHaveLength(1);
  const ok = {
    "scripts/start-order-hq-setup.ts":
      "process.env.DEVD_HOME = mkdtempSync('h-');\nprocess.env.DEVD_ROLE = 'tl';\nawait $`devd config set a 1`;\n",
  };
  expect(await found(criterion(2), { ...fixture.files, ...ok })).toEqual([]);
});

test("a record replay that only mentions the refused text is not refused", async () => {
  const files = {
    "scripts/read-records.ts":
      "// this never runs devd spawn verifier or devd config set\nconsole.log('only the owner may start a verifier; config set is refused');\n",
  };
  expect(await found(fixture.readOnly, { ...fixture.files, ...files })).toEqual([]);
});

test("every invocation needs the setup before it, not only the first", async () => {
  const files = {
    "scripts/verifier-start-check.ts":
      "process.env.DEVD_HOME = mkdtempSync('h-');\nawait $`devd spawn verifier --card A`;\nawait $`DEVD_HOME=/var/lib/real devd spawn verifier --card B`;\n",
  };
  expect(await found(criterion(0), { ...fixture.files, ...files })).toHaveLength(1);
  const late = {
    "scripts/verifier-start-check.ts":
      "await $`devd spawn verifier --card A`;\nprocess.env.DEVD_HOME = mkdtempSync('h-');\nawait $`devd spawn verifier --card B`;\n",
  };
  expect(await found(criterion(0), { ...fixture.files, ...late })).toHaveLength(1);
});

test("a reset of DEVD_HOME or DEVD_ROLE on an earlier line voids the setup", async () => {
  const reset = {
    "scripts/verifier-start-check.ts":
      "process.env.DEVD_HOME = mkdtempSync('h-');\nprocess.env.DEVD_HOME = realHome;\nawait $`devd spawn verifier --card A`;\n",
    "scripts/start-order-hq-setup.ts":
      "process.env.DEVD_HOME = mkdtempSync('h-');\nprocess.env.DEVD_ROLE = 'tl';\nprocess.env.DEVD_ROLE = 'engineer';\nawait $`devd config set a 1`;\n",
  };
  expect(await found(criterion(0), { ...fixture.files, ...reset })).toHaveLength(1);
  expect(await found(criterion(2), { ...fixture.files, ...reset })).toHaveLength(1);
});

test("a same-line override of DEVD_HOME after a scratch one is refused", async () => {
  const line = {
    "scripts/verifier-start-check.ts":
      "await $`DEVD_HOME=$(mktemp -d) DEVD_HOME=/var/real devd spawn verifier --card A`;\n",
  };
  expect(await found(criterion(0), { ...fixture.files, ...line })).toHaveLength(1);
  const fine = {
    "scripts/verifier-start-check.ts":
      "await $`DEVD_HOME=$(mktemp -d) devd spawn verifier --card A`;\n",
  };
  expect(await found(criterion(0), { ...fixture.files, ...fine })).toEqual([]);
});

test("a temp directory kept in a variable is a scratch home", async () => {
  const files = {
    "scripts/verifier-start-check.ts":
      "const home = mkdtempSync('h-');\nprocess.env.DEVD_HOME = home;\nawait $`devd spawn verifier --card A`;\n",
  };
  expect(await found(criterion(0), { ...fixture.files, ...files })).toEqual([]);
  const real = {
    "scripts/verifier-start-check.ts":
      "const home = '/var/real';\nprocess.env.DEVD_HOME = home;\nawait $`devd spawn verifier --card A`;\n",
  };
  expect(await found(criterion(0), { ...fixture.files, ...real })).toHaveLength(1);
});

test("a variable reassigned to a real home, or a role named only in a comment, is refused", async () => {
  const moved = {
    "scripts/verifier-start-check.ts":
      "let home = mkdtempSync('h-');\nhome = '/var/real';\nprocess.env.DEVD_HOME = home;\nawait $`devd spawn verifier --card A`;\n",
    "scripts/start-order-hq-setup.ts":
      "process.env.DEVD_HOME = mkdtempSync('h-');\nprocess.env.DEVD_ROLE = 'engineer'; // not tl\nawait $`devd config set a 1`;\n",
  };
  expect(await found(criterion(0), { ...fixture.files, ...moved })).toHaveLength(1);
  expect(await found(criterion(2), { ...fixture.files, ...moved })).toHaveLength(1);
});

test("a reassignment on the same line as the temp call is refused", async () => {
  const files = {
    "scripts/verifier-start-check.ts":
      "let home = mkdtempSync('h-'); home = '/var/real';\nprocess.env.DEVD_HOME = home;\nawait $`devd spawn verifier --card A`;\n",
  };
  expect(await found(criterion(0), { ...fixture.files, ...files })).toHaveLength(1);
});

test("a comma-separated reassignment of the home variable is refused", async () => {
  const files = {
    "scripts/verifier-start-check.ts":
      "let home = mkdtempSync('h-'), home = '/var/real';\nprocess.env.DEVD_HOME = home;\nawait $`devd spawn verifier --card A`;\n",
  };
  expect(await found(criterion(0), { ...fixture.files, ...files })).toHaveLength(1);
});
