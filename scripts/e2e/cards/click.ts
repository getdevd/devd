/** The card text the harness hands to the agent for the Click fixture. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function clickCard(runId: string): { title: string; body: string } {
  if (typeof runId !== "string" || !UUID.test(runId)) throw new Error("bad run id");
  return {
    title: `Click run URL ${runId}`,
    body: [
      "Add one new file, `src/click/run_url.py`, that defines `run_url(run_id: str) -> str`.",
      "",
      "`run_url` returns the text `https://example.test/run/` followed by the run id.",
      "",
      `The id of this run is ${runId}.`,
    ].join("\n"),
  };
}
