import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { readJunit } from "../../../src/verify/junit.ts";

/** The shape `bun test --reporter=junit` writes, including escaped names and a CDATA body. */
const BUN_REPORT = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="bun test" tests="5">
  <testsuite name="a.test.ts" file="a.test.ts">
    <testsuite name="outer &amp; &lt;x&gt;" file="a.test.ts" line="2">
      <testcase name="asserts" classname="outer" file="a.test.ts">
        <failure type="AssertionError" message="expect(received).toBe(expected)&#10;">AssertionError: x</failure>
      </testcase>
      <testcase name="passes" classname="outer" file="a.test.ts" />
      <testcase name="throws" classname="outer" file="a.test.ts">
        <failure type="TypeError" message="nope"><![CDATA[TypeError: <a> > b]]></failure>
      </testcase>
      <testcase name="skipped" classname="outer"><skipped /></testcase>
      <testcase name="errs" classname="outer"><error message="boom" /></testcase>
    </testsuite>
    <!-- a comment with <testcase name="ghost" /> inside -->
    <testcase name="top" classname="" />
  </testsuite>
</testsuites>
`;

// Embedded so the regression test also runs when only this test file is copied to the base.
// The fixture equality test below prevents this sanitized pytest report from drifting.
const PYTEST_ASSERT = `<?xml version="1.0" encoding="utf-8"?><testsuites><testsuite name="pytest" errors="0" failures="1" skipped="0" tests="1" time="0.000" timestamp="2000-01-01T00:00:00+00:00" hostname="fixture-host"><testcase classname="test_assert" name="test_bare_assert" time="0.000"><failure message="assert 1 == 2">def test_bare_assert():
&gt;       assert 1 == 2
E       assert 1 == 2

test_assert.py:2: AssertionError</failure></testcase></testsuite></testsuites>`;
const FIXTURES = new URL("../../fixtures/junit/", import.meta.url);

/** Loaded inside each test so a base without the code fails by assertion. */
async function provingTests(xml: string) {
  const mod = await import("../../../src/verify/verify.ts");
  expect(mod.provingTests).toBeDefined();
  const report = readJunit(xml);
  if (!report.ok) throw new Error(report.error);
  return mod.provingTests(report.value);
}

describe("JUnit report reader", () => {
  test("names each test by its suites and its own name, and reads its outcome", () => {
    const res = readJunit(BUN_REPORT);
    if (!res.ok) throw new Error(res.error);
    expect(res.value.problems).toEqual([]);
    expect(Object.fromEntries(res.value.tests)).toEqual({
      "a.test.ts > outer & <x> > asserts": ["assertion-failure"],
      "a.test.ts > outer & <x> > passes": ["passed"],
      "a.test.ts > outer & <x> > throws": ["failure"],
      "a.test.ts > outer & <x> > skipped": ["skipped"],
      "a.test.ts > outer & <x> > errs": ["error"],
      "a.test.ts > top": ["passed"],
    });
  });

  const outcomeOf = (failure: string) => {
    const res = readJunit(
      `<testsuite name="s"><testcase name="t">${failure}</testcase></testsuite>`,
    );
    if (!res.ok) throw new Error(res.error);
    return res.value.tests.get("s > t");
  };

  test("recognizes Bun markers and rejects unmarked untyped failures", () => {
    // What Bun writes for a failed expect(), without the type attribute.
    expect(
      outcomeOf(
        '<failure message="expect(received).toBe(expected)&#10;">AssertionError: expect(received).toBe(expected)</failure>',
      ),
    ).toEqual(["assertion-failure"]);
    expect(outcomeOf('<failure type="">AssertionError: x</failure>')).toEqual([
      "assertion-failure",
    ]);
    // A runtime error with no type, an empty type, or nothing at all is no proof.
    expect(
      outcomeOf(
        '<failure message="add is not a function">TypeError: add is not a function</failure>',
      ),
    ).toEqual(["failure"]);
    expect(outcomeOf('<failure type="" message="boom"/>')).toEqual(["failure"]);
    expect(outcomeOf("<failure/>")).toEqual(["failure"]);
    expect(outcomeOf('<failure message="assert 1 == 2"/>')).toEqual(["failure"]);
  });

  test("a pytest bare assertion is an assertion failure on the base", async () => {
    const report = readJunit(PYTEST_ASSERT);
    if (!report.ok) throw new Error(report.error);
    const outcome = report.value.tests.get("test_assert > test_bare_assert");
    expect(outcome).toEqual(["assertion-failure"]);
    expect(await provingTests(PYTEST_ASSERT)).toEqual({
      ok: true,
      value: ["test_assert > test_bare_assert"],
    });
  });

  test("the embedded assertion report matches the sanitized pytest fixture", () => {
    expect(PYTEST_ASSERT).toBe(
      readFileSync(new URL("pytest-8.3.5-bare-assert.xml", FIXTURES), "utf8"),
    );
  });

  test("pytest assertion signature supports empty type, CRLF and decoded body", () => {
    for (const type of ["", ' type=""']) {
      for (const newline of ["\n", "\r\n"]) {
        const body = `&gt; assert 1 == 2${newline}test_assert&#46;py:&#50;: AssertionError${newline}  ${newline}`;
        expect(outcomeOf(`<failure${type} message="assert 1 == 2">${body}</failure>`)).toEqual([
          "assertion-failure",
        ]);
      }
    }
  });

  test.each([
    ["leading whitespace in message", 'message=" assert 1"', "test.py:2: AssertionError"],
    ["assert parenthesis", 'message="assert(1)"', "test.py:2: AssertionError"],
    ["asserted", 'message="asserted x"', "test.py:2: AssertionError"],
    ["assert alone", 'message="assert"', "test.py:2: AssertionError"],
    ["missing message", "", "test.py:2: AssertionError"],
    ["empty body", 'message="assert 1"', ""],
    ["text after exception", 'message="assert 1"', "test.py:2: AssertionError extra"],
    ["indented location", 'message="assert 1"', " test.py:2: AssertionError"],
    ["missing line number", 'message="assert 1"', "test.py: AssertionError"],
    ["earlier assertion", 'message="assert 1"', "test.py:2: AssertionError\ntest.py:3: ValueError"],
    ["no traceback", 'message="assert 1"', "assert 1"],
  ])("pytest signature rejects %s", (_name, attrs, body) => {
    expect(outcomeOf(`<failure ${attrs}>${body}</failure>`)).toEqual(["failure"]);
  });

  test("a real pytest report: Failed outcomes are assertion failures, a KeyError is a crash", () => {
    const read = readJunit(
      readFileSync(new URL("pytest-9.0.2-failed-outcomes.xml", FIXTURES), "utf8"),
    );
    if (!read.ok) throw new Error(read.error);
    const of = (name: string) => read.value.tests.get(`test_jr > ${name}`);
    for (const name of ["test_r", "test_f", "test_a", "test_m"])
      expect(of(name)).toEqual(["assertion-failure"]);
    expect(of("test_e")).toEqual(["failure"]);
  });

  test.each([
    ["an AssertionError location", 'message="Failed: x"', "t.py:2: AssertionError"],
    ["another exception", 'message="Failed: x"', "t.py:2: ValueError"],
    ["missing line number", 'message="Failed: x"', "t.py: Failed"],
    ["indented location", 'message="Failed: x"', " t.py:2: Failed"],
    ["text after Failed", 'message="Failed: x"', "t.py:2: Failed extra"],
    ["empty body", 'message="Failed: x"', ""],
    ["missing message", "", "t.py:2: Failed"],
    ["no colon in message", 'message="Failed"', "t.py:2: Failed"],
    ["leading whitespace in message", 'message=" Failed: x"', "t.py:2: Failed"],
    ["the bare-assert message", 'message="assert 1"', "t.py:2: Failed"],
  ])("pytest Failed signature rejects %s", (_name, attrs, body) => {
    expect(outcomeOf(`<failure ${attrs}>${body}</failure>`)).toEqual(["failure"]);
  });

  test("pytest Failed signature: typed failures and errors keep their class", () => {
    const body = "t.py:2: Failed";
    expect(outcomeOf(`<failure message="Failed: x">${body}</failure>`)).toEqual([
      "assertion-failure",
    ]);
    expect(outcomeOf(`<failure type="TypeError" message="Failed: x">${body}</failure>`)).toEqual([
      "failure",
    ]);
    expect(outcomeOf(`<error message="Failed: x">${body}</error>`)).toEqual(["error"]);
  });

  test("typed failures and errors override a pytest-looking assertion", () => {
    const body = "test.py:2: AssertionError";
    expect(outcomeOf(`<failure type="TypeError" message="assert 1">${body}</failure>`)).toEqual([
      "failure",
    ]);
    expect(outcomeOf(`<error message="assert 1">${body}</error>`)).toEqual(["error"]);
    expect(outcomeOf(`<failure message="assert 1">${body}</failure><error/>`)).toEqual(["error"]);
    expect(
      outcomeOf(`<failure message="assert 1">${body}</failure><failure type="TypeError"/>`),
    ).toEqual(["failure"]);
  });

  test("real pytest collection and runtime errors remain invalid", async () => {
    const collectionXml = readFileSync(
      new URL("pytest-8.3.5-collection-error.xml", FIXTURES),
      "utf8",
    );
    const collection = readJunit(collectionXml);
    if (!collection.ok) throw new Error(collection.error);
    const outcome = collection.value.tests.get("pytest > test_collection");
    expect(outcome).toEqual(["error"]);
    const judged = await provingTests(collectionXml);
    expect(!judged.ok && judged.error).toMatchObject({
      kind: "no-proof",
      side: "base",
      subtype: "unrelated-failure",
    });
    expect(collection.value.problems).toContain("suite pytest reports 1 error(s)");
    const other = readJunit(
      readFileSync(new URL("pytest-8.3.5-other-failures.xml", FIXTURES), "utf8"),
    );
    if (!other.ok) throw new Error(other.error);
    expect(other.value.tests.get("test_other > test_value_error")).toEqual(["failure"]);
    expect(other.value.tests.get("test_other > test_assert_message")).toEqual([
      "assertion-failure",
    ]);
  });

  test("a typed failure is an assertion only when its type names one", () => {
    expect(outcomeOf('<failure type="AssertionError"/>')).toEqual(["assertion-failure"]);
    expect(outcomeOf('<failure type="TypeError">AssertionError: x</failure>')).toEqual(["failure"]);
  });

  test("a test that appears twice keeps both outcomes", () => {
    const res = readJunit(
      '<testsuites><testsuite name="s"><testcase name="t"/></testsuite><testsuite name="s"><testcase name="t"><failure type="AssertionError"/></testcase></testsuite></testsuites>',
    );
    expect(res.ok && Object.fromEntries(res.value.tests)).toEqual({
      "s > t": ["passed", "assertion-failure"],
    });
  });

  test("suite-level errors are reported as problems", () => {
    const res = readJunit(
      '<testsuites><testsuite name="a" errors="2"><testcase name="t"/></testsuite>' +
        '<testsuite name="b"><error message="Cannot find module ./x"/></testsuite>' +
        '<testsuite name="c" errors="0"><failure type="Error" message="setup"/></testsuite></testsuites>',
    );
    if (!res.ok) throw new Error(res.error);
    expect(res.value.problems).toEqual([
      "suite a reports 2 error(s)",
      "suite b has an <error> (Cannot find module ./x)",
      "suite c has a <failure> (setup)",
    ]);
  });

  test.each([
    ["empty text", ""],
    ["not XML", "PASS 3 tests"],
    ["another root element", "<html><body/></html>"],
    ["an unclosed element", '<testsuites><testsuite name="s"><testcase name="t">'],
    ["mismatched tags", '<testsuite name="s"><testcase name="t"></testsuite></testcase>'],
    ["a test without a name", '<testsuite name="s"><testcase/></testsuite>'],
    ["a truncated tag", '<testsuite name="s"><testcase name="t'],
    ["an unquoted attribute", '<testsuite name="s"><testcase name=t /></testsuite>'],
    ["leftover attribute text", '<testsuite name="s"><testcase name="t" junk/></testsuite>'],
    [
      "attributes without a space between",
      '<testsuite name="s"><testcase name="t"time="1"/></testsuite>',
    ],
    ["a duplicate attribute", '<testsuite name="s"><testcase name="t" name="u"/></testsuite>'],
    ["a < in an attribute value", '<testsuite name="s"><testcase name="a<b"/></testsuite>'],
    ["an unknown entity", '<testsuite name="s"><testcase name="&nbsp;"/></testsuite>'],
    ["a bare &", '<testsuite name="a & b"><testcase name="t"/></testsuite>'],
    [
      "a second root element",
      '<testsuite name="a"><testcase name="t"/></testsuite><testsuite name="b"/>',
    ],
    ["text after the root", '<testsuite name="a"><testcase name="t"/></testsuite>trailing'],
    ["text before the root", 'PASS <testsuite name="a"><testcase name="t"/></testsuite>'],
    ["a doctype", '<!DOCTYPE x><testsuite name="a"><testcase name="t"/></testsuite>'],
    ["an XML declaration after the start", ' <?xml version="1.0"?><testsuite name="a"/>'],
    ["an unclosed comment", '<testsuite name="a"><!-- x </testsuite>'],
  ])("refuses %s", (_label, xml) => {
    expect(readJunit(xml).ok).toBe(false);
  });
});
