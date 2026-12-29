import { createHash } from "node:crypto";
import type { Result } from "./result.ts";
import type { DesignSnapshotRow, Store } from "./store.ts";

/** The titles of the sections that every review and verifier gets, whatever the card says. */
const CORE_TITLES: readonly string[] = [
  "summary",
  "how to read the diagrams",
  "rules across all of them",
  "order of work",
];

/** A name that appears in at most this many sections marks those sections as touched. */
const MAX_SECTIONS_PER_NAME = 3;

/** One `## ` section of the design: its title and its text, from its heading to the next. */
export type DesignSection = { readonly title: string; readonly text: string };

/** The design as one read gave it, or as the last stored snapshot gave it. */
export type DesignRead = {
  readonly docId: string;
  readonly title: string;
  readonly updatedAt: string;
  readonly sha256: string;
  readonly content: string;
  /** True when the tracker could not be read and this is the last stored snapshot. */
  readonly stale: boolean;
};

/** What the loader needs of a tracker. */
export type DesignSource = {
  document(
    id: string,
  ): Promise<Result<{ title: string; content: string; updatedAt: string }, { kind: string }>>;
};

export const sha256Of = (content: string): string =>
  createHash("sha256").update(content).digest("hex");

/** The sections of the content, split at `## ` headings outside code fences. */
export function splitDesign(content: string): DesignSection[] {
  const sections: { title: string; lines: string[] }[] = [];
  let fence: { char: string; len: number } | null = null;
  for (const line of content.split("\n")) {
    const mark = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence === null && mark?.[1] !== undefined) {
      fence = { char: mark[1].charAt(0), len: mark[1].length };
    } else if (
      fence !== null &&
      mark?.[1] !== undefined &&
      mark[1].charAt(0) === fence.char &&
      mark[1].length >= fence.len &&
      (mark[2] ?? "").trim() === ""
    ) {
      fence = null;
    } else if (fence === null) {
      const heading = /^## (.*\S)\s*$/.exec(line);
      if (heading?.[1] !== undefined) {
        sections.push({ title: heading[1], lines: [line] });
        continue;
      }
    }
    sections.at(-1)?.lines.push(line);
  }
  return sections.map((s) => ({ title: s.title, text: s.lines.join("\n").trimEnd() }));
}

/** The identifiers of a card text: backticked names with `_`, `.`, `:`, `/` or a case change. */
function identifiersOf(cardText: string): string[] {
  const found = new Set<string>();
  for (const m of cardText.matchAll(/`([^`\n]+)`/g)) {
    const name = (m[1] ?? "").trim();
    if (/^[^\s]+$/.test(name) && /[_.:/]|[a-z][A-Z]/.test(name)) found.add(name);
  }
  return [...found];
}

/** What the design sends for one card text. */
type DesignChoice = {
  readonly titles: readonly string[];
  readonly core: readonly DesignSection[];
  readonly touched: readonly DesignSection[];
  /** True when the sections cannot be chosen and the whole document goes. */
  readonly whole: boolean;
};

function chooseSections(content: string, cardText: string): DesignChoice {
  const sections = splitDesign(content);
  const titles = sections.map((s) => s.title);
  const chooseable = sections.some((s) => s.title.toLowerCase().startsWith("reference"));
  if (!chooseable) return { titles, core: [], touched: [], whole: true };
  const isCore = (s: DesignSection): boolean => CORE_TITLES.includes(s.title.toLowerCase());
  const touched = new Set<DesignSection>();
  for (const name of identifiersOf(cardText)) {
    const holding = sections.filter((s) => s.text.includes(name));
    if (holding.length > 0 && holding.length <= MAX_SECTIONS_PER_NAME) {
      for (const s of holding) if (!isCore(s)) touched.add(s);
    }
  }
  return {
    titles,
    core: sections.filter(isCore),
    touched: sections.filter((s) => touched.has(s)),
    whole: false,
  };
}

function fenced(text: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const ticks = "`".repeat(longest + 1);
  return `${ticks}\n${text}\n${ticks}`;
}

/** The prompt part for a design read and a card text. */
export function renderDesign(design: DesignRead, cardText: string): string {
  const choice = chooseSections(design.content, cardText);
  const lines = [
    `Approved design: ${design.title}`,
    `Design updatedAt: ${design.updatedAt}`,
    `Design sha256: ${design.sha256}`,
  ];
  if (design.stale) {
    lines.push(
      `The tracker could not be read. This design is stale: the last stored copy, updatedAt ${design.updatedAt}.`,
    );
  }
  lines.push("Report a finding when the card contradicts this design, and name the section.", "");
  if (choice.whole) {
    lines.push("The whole design:", fenced(design.content));
    return lines.join("\n");
  }
  lines.push("All sections:", ...choice.titles.map((t) => `- ${t}`), "");
  if (choice.core.length > 0) {
    lines.push("Core sections:", fenced(choice.core.map((s) => s.text).join("\n\n")), "");
  }
  if (choice.touched.length > 0) {
    lines.push(
      "Sections the card touches:",
      fenced(choice.touched.map((s) => s.text).join("\n\n")),
      "",
    );
  }
  lines.push('For any other section, run: devd design show "<section title>"');
  return lines.join("\n");
}

/**
 * True when a first message holds the whole design, or the list of every section title. The
 * list lines are the `- title` lines that `renderDesign` writes.
 */
export function designInMessage(design: DesignRead, message: string): boolean {
  if (message.includes(design.content)) return true;
  const lines = new Set(message.split("\n"));
  const titles = splitDesign(design.content).map((s) => s.title);
  return titles.length > 0 && titles.every((t) => lines.has(`- ${t}`));
}

/** What `findSection` answers. */
export type SectionMatch =
  | { readonly kind: "found"; readonly section: DesignSection }
  | { readonly kind: "none" | "many"; readonly titles: readonly string[] };

/** A section by title: an exact match (case-insensitive) or else a unique prefix. */
export function findSection(content: string, wanted: string): SectionMatch {
  const sections = splitDesign(content);
  const want = wanted.trim().toLowerCase();
  const exact = sections.filter((s) => s.title.toLowerCase() === want);
  const hits =
    exact.length > 0 ? exact : sections.filter((s) => s.title.toLowerCase().startsWith(want));
  const only = hits[0];
  if (hits.length === 1 && only !== undefined && want !== "")
    return { kind: "found", section: only };
  return {
    kind: hits.length === 0 || want === "" ? "none" : "many",
    titles: sections.map((s) => s.title),
  };
}

/**
 * Reads the design: from the tracker when it answers (and stores one snapshot per distinct
 * content), else the last stored snapshot marked stale, else null with one `design.unreadable`
 * event. A read failure never throws.
 */
export async function readDesign(input: {
  readonly store: Store;
  readonly docId: string;
  readonly source: DesignSource | null;
}): Promise<DesignRead | null> {
  const { store, docId, source } = input;
  let reason = "no tracker connection";
  if (source !== null) {
    try {
      const res = await source.document(docId);
      if (res.ok) {
        const { title, content, updatedAt } = res.value;
        const sha256 = sha256Of(content);
        store.addDesignSnapshot({ sha256, doc_id: docId, updated_at: updatedAt, title, content });
        return { docId, title, updatedAt, sha256, content, stale: false };
      }
      reason = `tracker read failed: ${res.error.kind}`;
    } catch (e) {
      reason = `tracker read threw: ${e instanceof Error ? e.name : "error"}`;
    }
  }
  return fromSnapshot(store.latestDesignSnapshot(docId), docId, store, reason);
}

function fromSnapshot(
  snap: DesignSnapshotRow | undefined,
  docId: string,
  store: Store,
  reason: string,
): DesignRead | null {
  if (snap === undefined) {
    store.appendEvent("design.unreadable", { doc: docId, reason });
    return null;
  }
  return {
    docId,
    title: snap.title,
    updatedAt: snap.updated_at,
    sha256: snap.sha256,
    content: snap.content,
    stale: true,
  };
}
