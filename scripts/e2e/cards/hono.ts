/** The card text the harness hands to the agent for the Hono fixture. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function honoCard(runId: string): { title: string; body: string } {
  if (typeof runId !== "string" || !UUID.test(runId)) throw new Error("bad run id");
  return {
    title: `Hono run endpoint ${runId}`,
    body: [
      "Add one file, `src/run-app.ts`, that exports `createRunApp(runId: string)`.",
      "",
      "`createRunApp` returns a `Hono` app. In that app, `GET /run` answers with",
      'status 200 and a text body made of the word "run", one space, and the run id.',
      "",
      `The id of this run is ${runId}.`,
    ].join("\n"),
  };
}
