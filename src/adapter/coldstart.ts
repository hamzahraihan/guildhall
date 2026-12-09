/**
 * Cold-start token accounting (docs/spec.md section 13): at most 3,000 tokens
 * over bare OpenCode v2 for the system prompt, tool schemas, and agent and
 * skill descriptions. Every number uses one fixed tokenizer —
 * gpt-tokenizer's o200k_base via countTokens — never a chars/4 estimate.
 *
 * The count is conservative: each agent's description AND full system prompt
 * are charged (in practice a system prompt enters a request only when that
 * agent is active), tools are charged as name + description + input/output
 * schema JSON, and skills charge 0 because the plugin registers none.
 * Config-file text (guildhall.jsonc) is user configuration, not plugin
 * prompt surface, and is not counted.
 */
import { countTokens } from 'gpt-tokenizer';
import { GUILD_AGENTS } from './agents.ts';
import { createGuildTools } from './tools.ts';

export const COLDSTART_BUDGET_TOKENS = 3000;
export const TOKENIZER_ID = 'gpt-tokenizer o200k_base';

export interface ColdstartBreakdown {
  readonly agents: Readonly<Record<string, number>>;
  readonly tools: Readonly<Record<string, number>>;
  readonly skills: number;
  readonly total: number;
}

export function measureColdstart(): ColdstartBreakdown {
  const agents: Record<string, number> = {};
  for (const [id, agent] of Object.entries(GUILD_AGENTS)) {
    agents[id] = countTokens(agent.description) + countTokens(agent.system);
  }
  const tools: Record<string, number> = {};
  // Construction is side-effect free; execute() is never called here.
  const built = createGuildTools({ workspaceRoot: '', runDir: '', planPath: '', runId: '' });
  for (const tool of built) {
    tools[tool.name] = countTokens(
      JSON.stringify({ name: tool.name, description: tool.description, input: tool.input, output: tool.output }),
    );
  }
  const skills = 0;
  const total =
    Object.values(agents).reduce((sum, n) => sum + n, 0) +
    Object.values(tools).reduce((sum, n) => sum + n, 0) +
    skills;
  return { agents, tools, skills, total };
}
