import { expect, test } from "bun:test";

/** Loaded at run time, so a tree without the helper fails each test by assertion, not by import. */
const loaded = await import("../../helpers/assertion-subject.ts").catch(() => undefined);
function about(source: string, helper: (s: string) => string | undefined = () => undefined) {
  expect(loaded).toBeDefined();
  if (loaded === undefined) throw new Error("test/helpers/assertion-subject.ts is missing");
  return loaded.assertionsAbout(source, (t) => t.includes("gone.ts"), helper);
}

test("an assertion on the output of an imported file is about that file", () => {
  const r = about(
    `import { run } from "../gone.ts";\nconst out = run();\nexpect(out.code).toBe(0);\n`,
  );
  expect(r.about).toBe(1);
  expect(r.other).toEqual([]);
});

test("a value from a path literal, through a declaration and a function, is about the file", () => {
  const r = about(
    `const S = join(root, "gone.ts");\nfunction go() { return spawn(S); }\nconst res = go();\nexpect(res.out).toBe("x");\n`,
  );
  expect(r.about).toBe(1);
});

test("an assertion on a value of another origin is counted apart", () => {
  const r = about(
    `import { run } from "../gone.ts";\nconst x = run();\nconst y = compute();\nexpect(x).toBe(1);\nexpect(y.total).toBe(2);\n`,
  );
  expect(r.about).toBe(1);
  expect(r.other).toEqual(["y.total"]);
});

test("a helper that the test imports and that names the file ties its exports to it", () => {
  const src = `import { rig } from "./helper.ts";\nconst w = rig();\nexpect(w.ok).toBe(true);\n`;
  expect(about(src).other).toEqual(["w.ok"]);
  expect(about(src, () => `export const rig = () => "gone.ts";`).about).toBe(1);
});

test("a result name that two tests both declare is judged in each test on its own", () => {
  const src = `import { run } from "../gone.ts";
test("a", () => { const r = run(); expect(r.code).toBe(0); });
test("b", () => { const r = compute(); expect(r.total).toBe(2); });
`;
  const r = about(src);
  expect(r.about).toBe(1);
  expect(r.other).toEqual(["r.total"]);
});

test("an assertion on a name that no scope ties to a file needs a named reason", () => {
  const r = about(`test("a", () => { expect(mystery).toBe(1); });\n`);
  expect(r.about).toBe(0);
  expect(r.other).toEqual(["mystery"]);
});

test("a parameter that shadows an import does not take the origin of the import", () => {
  const src = `import { run } from "../gone.ts";
function wrap(run) { return run; }
const r = wrap(compute());
expect(r.total).toBe(2);
const s = run();
expect(s.code).toBe(0);
`;
  const r = about(src);
  expect(r.about).toBe(1);
  expect(r.other).toEqual(["r.total"]);
});
