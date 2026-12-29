import { join } from "node:path";
import { z } from "zod";
import { describeConfigError, devdHome, loadConfig } from "../core/config.ts";
import { type DesignRead, findSection, splitDesign } from "../core/design-doc.ts";
import { describeStoreError, Store } from "../core/store.ts";
import { parseCommand } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { loadDesign } from "./design-load.ts";
import { viaHq } from "./messages.ts";

const USAGE = `usage: devd design show [<section>] [--all] [--json]

  (no argument)  the title, updatedAt, sha256 and the section list of the approved design
  <section>      one section, by title (case-insensitive; a unique prefix is enough)
  --all          the whole document
  --json         the same, as JSON

Reads the design from the tracker through devd and stores a snapshot. It changes nothing else.
`;

const Flags = z.strictObject({ all: z.boolean().optional(), json: z.boolean().optional() });

async function designLocal(args: readonly string[], deps: CliDeps): Promise<number> {
  const [sub, ...rest] = args;
  if (sub !== "show") {
    deps.err(
      `devd design: ${sub === undefined ? "a subcommand is needed" : `unknown subcommand ${sub}`}\n${USAGE}`,
    );
    return EXIT_USAGE;
  }
  const parsed = parseCommand(
    rest,
    { all: { type: "boolean" }, json: { type: "boolean" } },
    Flags,
    z.array(z.string().min(1)).max(1),
  );
  if (!parsed.ok) {
    deps.err(`devd design: ${parsed.error}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) {
    deps.err(`${describeConfigError(config.error)}\n`);
    return EXIT_USAGE;
  }
  if (config.value.design_doc === undefined) {
    deps.err("devd design: the config has no design_doc\n");
    return EXIT_FAIL;
  }
  const opened = Store.openIn(home, config.value, deps.clock);
  if (!opened.ok) {
    deps.err(`devd design: ${describeStoreError(opened.error)}\n`);
    return EXIT_FAIL;
  }
  const store = opened.value;
  try {
    const design = await loadDesign(config.value, home, deps, store);
    if (design === null) {
      deps.err("devd design: the design cannot be read and no copy is stored\n");
      return EXIT_FAIL;
    }
    return show(design, parsed.value.positionals[0], parsed.value.flags, deps);
  } finally {
    store.close();
  }
}

function show(
  design: DesignRead,
  wanted: string | undefined,
  flags: z.infer<typeof Flags>,
  deps: CliDeps,
): number {
  const titles = splitDesign(design.content).map((s) => s.title);
  const head = {
    title: design.title,
    updatedAt: design.updatedAt,
    sha256: design.sha256,
    stale: design.stale,
  };
  let body: string | null = null;
  if (flags.all === true) body = design.content;
  else if (wanted !== undefined) {
    const found = findSection(design.content, wanted);
    if (found.kind !== "found") {
      deps.err(
        `devd design: ${found.kind === "many" ? "more than one section matches" : "no section matches"} "${wanted}"; the sections are:\n${titles.map((t) => `- ${t}`).join("\n")}\n`,
      );
      return EXIT_FAIL;
    }
    body = found.section.text;
  }
  if (flags.json === true) {
    deps.out(
      `${JSON.stringify({ ...head, sections: titles, ...(body === null ? {} : { text: body }) })}\n`,
    );
    return EXIT_OK;
  }
  if (body !== null) {
    deps.out(`${body}\n`);
    return EXIT_OK;
  }
  deps.out(
    [
      `title: ${design.title}`,
      `updatedAt: ${design.updatedAt}`,
      `sha256: ${design.sha256}`,
      ...(design.stale
        ? ["stale: the tracker could not be read; this is the last stored copy"]
        : []),
      "sections:",
      ...titles.map((t) => `- ${t}`),
      "",
    ].join("\n"),
  );
  return EXIT_OK;
}

/** `devd design show [<section>] [--all] [--json]`. */
export const designCommand = viaHq("design", designLocal);
