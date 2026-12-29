import { z } from "zod";
import { buildDate } from "#build-date" with { type: "macro" };
import pkg from "../../package.json" with { type: "json" };

/**
 * The version is read from package.json at build time and baked into the compiled
 * binary. The release script refuses to tag a version that differs from package.json.
 */
export const VERSION: string = z
  .object({ version: z.string().regex(/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/) })
  .parse(pkg).version;

/**
 * The protocol of a call from a worker to HQ. Raise it when a call to HQ changes meaning:
 * a reply field, or an op input.
 */
export const HQ_PROTOCOL = 2;

/** When this build was made, in UTC as `YYYY-MM-DDTHH:mm:ssZ`. Bun records it at bundle time. */
const BUILD_DATE: string = buildDate();

/** What `devd --version` prints: the version on line 1, then `built: YYYY-MM-DD` on line 2. */
export function versionLine(version: string = VERSION, built: string = BUILD_DATE): string {
  return `${version}\nbuilt: ${built.slice(0, 10)}`;
}

/**
 * The version in what `devd --version` printed: its first word. An older build prints the
 * bare version, so this reads both. Empty when the output is empty.
 */
export function versionOfOutput(out: string): string {
  return out.trim().split(/\s+/)[0] ?? "";
}
