import { err, ok, type Result } from "../core/result.ts";

/**
 * How one test case ended. Only a failure that is clearly an assertion counts as an
 * assertion failure; any other failure is a crash in the test, not a proof.
 */
export type TestOutcome = "passed" | "assertion-failure" | "failure" | "error" | "skipped";

export type JunitReport = {
  /** Each test's outcomes, by id. A test that appears more than once keeps every outcome. */
  readonly tests: ReadonlyMap<string, readonly TestOutcome[]>;
  /** Errors outside any test case: a suite's `errors` count, or a failure or error on a suite. */
  readonly problems: readonly string[];
};

type XmlElement = {
  readonly name: string;
  readonly attrs: ReadonlyMap<string, string>;
  readonly children: readonly XmlElement[];
  /** The element's own text, CDATA included, without its children's text. */
  readonly text: string;
};

const NAME = /[A-Za-z_:][\w.:-]*/y;
const SPACE = /[ \t\r\n]*/y;
const REFERENCE = /&(?:(lt|gt|amp|quot|apos)|#([0-9]+)|#x([0-9a-fA-F]+));/y;
const NAMED: Readonly<Record<string, string>> = {
  lt: "<",
  gt: ">",
  amp: "&",
  quot: '"',
  apos: "'",
};
/** Deeper nesting than any real report; a cap keeps the recursion bounded. */
const MAX_DEPTH = 256;
const XML_DECLARATION = /^<\?xml[\s?]/i;

type Content = { readonly children: XmlElement[]; readonly text: string };

/**
 * A strict reader for the XML a JUnit report uses: one root element, elements with
 * quoted, space-separated, unique attributes, text, comments, CDATA and processing
 * instructions. Anything else, a DOCTYPE included, is refused. It never throws: the
 * first problem is kept in `error` and every step after it returns null.
 */
class XmlReader {
  readonly #s: string;
  #i = 0;
  error: string | null = null;

  constructor(text: string) {
    this.#s = text;
  }

  #fail(message: string): null {
    this.error ??= `${message} at offset ${this.#i}`;
    return null;
  }

  #at(literal: string): boolean {
    return this.#s.startsWith(literal, this.#i);
  }

  #match(re: RegExp): string | null {
    re.lastIndex = this.#i;
    const m = re.exec(this.#s);
    if (m === null) return null;
    this.#i += m[0].length;
    return m[0];
  }

  /** Skips whitespace; true when there was some. */
  #space(): boolean {
    return (this.#match(SPACE) ?? "") !== "";
  }

  /** Moves past the next `close`; false when it never comes. */
  #skipTo(close: string): boolean {
    const end = this.#s.indexOf(close, this.#i);
    if (end === -1) return false;
    this.#i = end + close.length;
    return true;
  }

  /** Replaces character and entity references; a bare `&` or an unknown entity is refused. */
  #decode(raw: string): string | null {
    let out = "";
    let last = 0;
    for (let amp = raw.indexOf("&"); amp !== -1; amp = raw.indexOf("&", last)) {
      REFERENCE.lastIndex = amp;
      const m = REFERENCE.exec(raw);
      if (m === null) return this.#fail("a bare & or an unknown entity");
      const [whole, named, dec, hex] = m;
      let char: string;
      if (named !== undefined) {
        char = NAMED[named] ?? "";
      } else {
        const code = dec === undefined ? Number.parseInt(hex ?? "", 16) : Number(dec);
        if (code === 0 || code > 0x10ffff) return this.#fail("an invalid character reference");
        char = String.fromCodePoint(code);
      }
      out += raw.slice(last, amp) + char;
      last = amp + whole.length;
    }
    return out + raw.slice(last);
  }

  #comment(): boolean {
    const start = this.#i;
    if (!this.#skipTo("-->")) return this.#fail("an unclosed comment") ?? false;
    if (this.#s.slice(start + 4, this.#i - 3).includes("--")) {
      return this.#fail("-- inside a comment") ?? false;
    }
    return true;
  }

  /** A comment or processing instruction, which may stand anywhere outside a tag. */
  #misc(): boolean {
    if (this.#at("<!--")) return this.#comment();
    if (!this.#at("<?")) return false;
    if (XML_DECLARATION.test(this.#s.slice(this.#i, this.#i + 6))) {
      return this.#fail("an XML declaration that is not at the start") ?? false;
    }
    return this.#skipTo("?>") || (this.#fail("an unclosed processing instruction") ?? false);
  }

  /** One `name="value"` after its leading whitespace. */
  #attr(attrs: Map<string, string>): boolean {
    const name = this.#match(NAME);
    if (name === null) return this.#fail("an invalid attribute") ?? false;
    this.#space();
    if (!this.#at("=")) return this.#fail(`attribute ${name} has no value`) ?? false;
    this.#i++;
    this.#space();
    const quote = this.#s[this.#i];
    if (quote !== '"' && quote !== "'") {
      return this.#fail(`attribute ${name} is not quoted`) ?? false;
    }
    const end = this.#s.indexOf(quote, this.#i + 1);
    if (end === -1) return this.#fail(`attribute ${name} is never closed`) ?? false;
    const raw = this.#s.slice(this.#i + 1, end);
    if (raw.includes("<")) return this.#fail(`attribute ${name} holds a <`) ?? false;
    const value = this.#decode(raw);
    if (value === null) return false;
    if (attrs.has(name)) return this.#fail(`attribute ${name} appears twice`) ?? false;
    attrs.set(name, value);
    this.#i = end + 1;
    return true;
  }

  #attrs(): Map<string, string> | null {
    const attrs = new Map<string, string>();
    for (;;) {
      const spaced = this.#space();
      if (this.#at(">") || this.#at("/>")) return attrs;
      if (!spaced) return this.#fail("attributes must be separated by whitespace");
      if (!this.#attr(attrs)) return null;
    }
  }

  #endTag(name: string): boolean {
    this.#i += 2;
    const closing = this.#match(NAME);
    this.#space();
    if (closing !== name || !this.#at(">")) {
      return this.#fail(`</${closing ?? ""}> does not close <${name}>`) ?? false;
    }
    this.#i++;
    return true;
  }

  /** Text up to the next markup, with its references replaced. */
  #text(): string | null {
    const next = this.#s.indexOf("<", this.#i);
    const raw = this.#s.slice(this.#i, next === -1 ? undefined : next);
    const decoded = this.#decode(raw);
    if (decoded === null) return null;
    this.#i += raw.length;
    return decoded;
  }

  #cdata(): string | null {
    const start = this.#i + 9;
    if (!this.#skipTo("]]>")) return this.#fail("an unclosed CDATA section");
    return this.#s.slice(start, this.#i - 3);
  }

  /**
   * Reads one piece of content: text, CDATA, a comment or processing instruction, or a
   * child element, which goes into `children`. Returns the text it adds, or null on error.
   */
  #node(children: XmlElement[], depth: number): string | null {
    if (this.#at("<![CDATA[")) return this.#cdata();
    if (this.#at("<!") || this.#at("<?"))
      return this.#misc() ? "" : this.#fail("unexpected markup");
    if (!this.#at("<")) return this.#text();
    const child = this.element(depth + 1);
    if (child === null) return null;
    children.push(child);
    return "";
  }

  /** The content of an open element, up to and including its end tag. */
  #content(name: string, depth: number): Content | null {
    const children: XmlElement[] = [];
    let text = "";
    for (;;) {
      if (this.#i >= this.#s.length) return this.#fail(`<${name}> is never closed`);
      if (this.#at("</")) return this.#endTag(name) ? { children, text } : null;
      const part = this.#node(children, depth);
      if (part === null) return null;
      text += part;
    }
  }

  element(depth: number): XmlElement | null {
    if (depth > MAX_DEPTH) return this.#fail("elements nested too deep");
    if (!this.#at("<")) return this.#fail("expected an element");
    this.#i++;
    const name = this.#match(NAME);
    if (name === null) return this.#fail("an invalid element name");
    const attrs = this.#attrs();
    if (attrs === null) return null;
    if (this.#at("/>")) {
      this.#i += 2;
      return { name, attrs, children: [], text: "" };
    }
    this.#i++;
    const content = this.#content(name, depth);
    return content === null ? null : { name, attrs, ...content };
  }

  /** Whitespace, comments and processing instructions; false when one of them failed. */
  #skipMisc(): boolean {
    while (this.#space() || this.#misc()) {
      // Nothing to keep.
    }
    return this.error === null;
  }

  /** The whole document: an optional declaration, then exactly one root element. */
  document(): XmlElement | null {
    if (XML_DECLARATION.test(this.#s) && !this.#skipTo("?>")) {
      return this.#fail("an unclosed XML declaration");
    }
    if (!this.#skipMisc()) return null;
    if (this.#at("<!")) return this.#fail("a DOCTYPE or other declaration");
    const root = this.element(0);
    if (root === null || !this.#skipMisc()) return null;
    if (this.#i !== this.#s.length) return this.#fail("content after the root element");
    return root;
  }
}

/** What Bun writes at the start of a failed expect(), in the body or the message. */
const BUN_ASSERTION = /^\s*(AssertionError\b|expect\()/;
/**
 * The two pytest test-failure forms: a bare `assert`, and pytest's own `Failed`
 * (`pytest.fail`, `pytest.raises` with no exception). Each is a message marker and
 * the marker of the last body line.
 */
const PYTEST_FORMS: readonly (readonly [RegExp, RegExp])[] = [
  [/^assert\s/, /^\S[^\r\n]*:\d+: AssertionError$/],
  [/^Failed: /, /^\S[^\r\n]*:\d+: Failed$/],
];

function pytestAssertion(message: string, body: string): boolean {
  const lines = body.split(/\r?\n/);
  while (lines.length > 0 && /^\s*$/.test(lines[lines.length - 1] ?? "")) lines.pop();
  const last = lines[lines.length - 1] ?? "";
  return PYTEST_FORMS.some(([msg, location]) => msg.test(message) && location.test(last));
}

/**
 * A failure is an assertion when its type names one, or, with no type, when its
 * message or body carries Bun's assertion marker, or both markers of one pytest
 * form appear. An untyped failure without these is a crash.
 */
function failureOutcome(el: XmlElement): TestOutcome {
  const type = el.attrs.get("type") ?? "";
  if (type !== "") return /assert/i.test(type) ? "assertion-failure" : "failure";
  const message = el.attrs.get("message") ?? "";
  return BUN_ASSERTION.test(message) ||
    BUN_ASSERTION.test(el.text) ||
    pytestAssertion(message, el.text)
    ? "assertion-failure"
    : "failure";
}

/** The worst result wins: an error over a crash, a crash over an assertion, a skip over a pass. */
const RANK: Readonly<Record<TestOutcome, number>> = {
  passed: 0,
  skipped: 1,
  "assertion-failure": 2,
  failure: 3,
  error: 4,
};

function childOutcome(el: XmlElement): TestOutcome | null {
  switch (el.name) {
    case "failure":
      return failureOutcome(el);
    case "error":
      return "error";
    case "skipped":
      return "skipped";
    default:
      return null;
  }
}

function caseOutcome(testcase: XmlElement): TestOutcome {
  let outcome: TestOutcome = "passed";
  for (const child of testcase.children) {
    const o = childOutcome(child);
    if (o !== null && RANK[o] > RANK[outcome]) outcome = o;
  }
  return outcome;
}

function messageOf(el: XmlElement): string {
  const message = el.attrs.get("message") ?? el.text.trim().split("\n")[0] ?? "";
  return message === "" ? "no message" : message;
}

class JunitWalker {
  readonly tests = new Map<string, TestOutcome[]>();
  readonly problems: string[] = [];

  /** A pytest report has one suite, so a testcase's `classname` names its module. */
  readonly #pytest: boolean;

  constructor(pytest = false) {
    this.#pytest = pytest;
  }

  /** Walks a <testsuites> or <testsuite>; returns an error text for a test without a name. */
  walk(el: XmlElement, suites: readonly string[]): string | null {
    const path = el.name === "testsuite" ? [...suites, el.attrs.get("name") ?? ""] : suites;
    const label = path.join(" > ") || el.name;
    const errors = el.attrs.get("errors");
    if (errors !== undefined && errors.trim() !== "0") {
      this.problems.push(`suite ${label} reports ${errors} error(s)`);
    }
    for (const child of el.children) {
      const problem = this.#child(child, path, label);
      if (problem !== null) return problem;
    }
    return null;
  }

  #child(child: XmlElement, path: readonly string[], label: string): string | null {
    switch (child.name) {
      case "testsuite":
        return this.walk(child, path);
      case "testcase": {
        const name = child.attrs.get("name");
        if (name === undefined || name === "") return "a <testcase> has no name";
        const classname = child.attrs.get("classname") ?? "";
        const id =
          this.#pytest && classname !== "" ? `${classname} > ${name}` : [...path, name].join(" > ");
        this.tests.set(id, [...(this.tests.get(id) ?? []), caseOutcome(child)]);
        return null;
      }
      case "failure":
        this.problems.push(`suite ${label} has a <failure> (${messageOf(child)})`);
        return null;
      case "error":
        this.problems.push(`suite ${label} has an <error> (${messageOf(child)})`);
        return null;
      default:
        return null;
    }
  }
}

/**
 * Reads a JUnit XML report. A test's id is the names of its enclosing `<testsuite>`
 * elements and its own name, joined by " > ": for a Bun report,
 * `test/x.test.ts > describe block > test name`. Anything that is not well-formed XML
 * with a `<testsuites>` or `<testsuite>` root is refused.
 */
export function readJunit(xml: string): Result<JunitReport, string> {
  const reader = new XmlReader(xml);
  const root = reader.document();
  if (root === null) return err(`the report is not well-formed XML: ${reader.error ?? "unknown"}`);
  if (root.name !== "testsuites" && root.name !== "testsuite") {
    return err(`the root element is <${root.name}>, not <testsuites> or <testsuite>`);
  }
  const first =
    root.name === "testsuite" ? root : root.children.find((c) => c.name === "testsuite");
  const walker = new JunitWalker(first?.attrs.get("name") === "pytest");
  const problem = walker.walk(root, []);
  if (problem !== null) return err(problem);
  return ok({ tests: walker.tests, problems: walker.problems });
}

/** The most failed test names one report gives. */
const FAILED_TESTS_MAX = 50;

/**
 * The ids of the tests that failed or errored, sorted, at most `FAILED_TESTS_MAX`. A test
 * with any failing outcome counts; a skipped test does not.
 */
export function failedTestIds(report: JunitReport): string[] {
  const ids: string[] = [];
  for (const [id, outcomes] of report.tests) {
    if (outcomes.some((o) => o !== "passed" && o !== "skipped")) ids.push(id);
  }
  return ids.sort().slice(0, FAILED_TESTS_MAX);
}
