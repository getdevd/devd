import { LinearClient } from "@linear/sdk";
import type { InitLinearApi } from "../cli/deps.ts";
import { graphqlUrlOverride } from "./app-token.ts";

const STATE_COLOR = "#bec2c8";

/** The Linear calls of `devd init` over @linear/sdk, which only this folder may import. */
export function realInitApi(apiKey: string): InitLinearApi {
  const apiUrl = graphqlUrlOverride();
  const client = new LinearClient({ apiKey, ...(apiUrl === undefined ? {} : { apiUrl }) });
  const item = (x: { id: string; name: string }) => ({ id: x.id, name: x.name });
  const team = (x: { id: string; name: string; key: string }) => ({ ...item(x), key: x.key });
  const made = <T extends { id: string; name: string }>(what: string, got: T | undefined): T => {
    if (got === undefined) throw new Error(`Linear did not return the ${what} it created`);
    return got;
  };
  return {
    workspace: async () => (await client.organization).urlKey,
    teams: async () => {
      const viewer = await client.viewer;
      return (await viewer.teams()).nodes.map(team);
    },
    createTeam: async (name) => {
      const res = await client.createTeam({ name });
      return team(made("team", await res.team));
    },
    projects: async (teamId) => {
      const team = await client.team(teamId);
      return (await team.projects()).nodes.map(item);
    },
    createProject: async (teamId, name) => {
      const res = await client.createProject({ name, teamIds: [teamId] });
      return item(made("project", await res.project));
    },
    milestones: async (projectId) => {
      const project = await client.project(projectId);
      return (await project.projectMilestones()).nodes.map(item);
    },
    states: async (teamId) => {
      const res = await client.workflowStates({ filter: { team: { id: { eq: teamId } } } });
      return res.nodes.map(item);
    },
    createState: async (teamId, name, type) => {
      const res = await client.createWorkflowState({ teamId, name, type, color: STATE_COLOR });
      return item(made("state", await res.workflowState));
    },
  };
}
