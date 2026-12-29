import { expect, test } from "bun:test";

import { readJunit } from "../../../src/verify/junit.ts";

const SAME_NAME = `<?xml version="1.0" encoding="utf-8"?>
<testsuites><testsuite name="pytest" errors="0" failures="0" skipped="0" tests="2"><testcase classname="tests.a.test_x" name="test_ok" time="0.001"/><testcase classname="tests.b.test_x" name="test_ok" time="0.001"/></testsuite></testsuites>`;
const A = "tests.a.test_x > test_ok";
const B = "tests.b.test_x > test_ok";

const cases = (bFailure = false) =>
  `<testcase classname="tests.a.test_x" name="test_ok"/>` +
  `<testcase classname="tests.b.test_x" name="test_ok">${
    bFailure ? `<failure message="assert 1 == 2">x.py:1: AssertionError</failure>` : ""
  }</testcase>`;
const nested = (b = false) =>
  `<testsuites><testsuite name="pytest">${cases(b)}</testsuite></testsuites>`;

function tests(xml: string) {
  const res = readJunit(xml);
  if (!res.ok) throw new Error(res.error);
  return res.value.tests;
}

test("a pytest report in <testsuites> gets one id per module", () => {
  const map = tests(SAME_NAME);
  expect(map.size).toBe(2);
  expect([...map.keys()].sort()).toEqual([A, B]);
});

test("a root pytest suite gives the same ids; no classname keeps the old id", () => {
  const map = tests(`<testsuite name="pytest">${cases()}<testcase name="bare"/></testsuite>`);
  expect([...map.keys()].sort()).toEqual([A, B, "pytest > bare"].sort());
});

test("a failure in one module is not seen by the other id", () => {
  const map = tests(nested(true));
  expect(map.get(A)).toEqual(["passed"]);
  expect(map.get(B)).toEqual(["assertion-failure"]);
});

test("a report that is not pytest keeps its suite ids", () => {
  const map = tests(
    `<testsuites><testsuite name="test/a.test.ts"><testsuite name="block">` +
      `<testcase classname="test/a.test.ts" name="works"/>` +
      `<testcase classname="other" name="again"/></testsuite></testsuite></testsuites>`,
  );
  expect([...map.keys()]).toEqual([
    "test/a.test.ts > block > works",
    "test/a.test.ts > block > again",
  ]);
});
