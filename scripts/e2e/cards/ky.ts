/** The card text the harness hands to the agent for the Ky fixture. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function kyCard(runId: string): { title: string; body: string } {
  if (typeof runId !== "string" || !UUID.test(runId)) throw new Error("bad run id");
  return {
    title: `Ky run URL ${runId}`,
    body: [
      "Add one new file, `source/run-url.ts`, that exports `runUrl(runId: string): string`.",
      "",
      "`runUrl` returns the text `https://example.test/run/` followed by the run id.",
      "",
      `The id of this run is ${runId}.`,
    ].join("\n"),
  };
}
