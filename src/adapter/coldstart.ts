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
 *
 * Custom agents and built-in prompt overrides (passed via the optional
 * `config`/`customAgents`/`agentPrompts` of `measureColdstart`) ARE plugin
 * prompt surface once provided, so they are charged the same way: a custom
 * definition charges description + system, a built-in charges its effective
 * (prompt-replaced / promptAppend-appended) system exactly as plugin.ts
 * registers it. With no customs provided the count is unchanged, which is
 * what `measureColdstartWithSkills` in skills.ts (built on this counter)
 * reports for the default config.
 */
import { GUILD_AGENTS } from './agents.ts';
import {
  agentPromptsOf,
  createGuildTools,
  customAgentsOf,
  effectiveAgentSystem,
  type AgentPromptOverrideLike,
  type CustomAgentLike,
} from './tools.ts';

export const COLDSTART_BUDGET_TOKENS = 3000;
export const TOKENIZER_ID = 'gpt-tokenizer o200k_base';

export interface ColdstartBreakdown {
  readonly agents: Readonly<Record<string, number>>;
  readonly tools: Readonly<Record<string, number>>;
  readonly skills: number;
  readonly total: number;
}

/** Optional custom-agent surface to charge; absent means the default built-ins only. */
export interface MeasureColdstartOptions {
  /** A resolved guildhall config (its `customAgents`/`agentPrompts` are read structurally). */
  readonly config?: Parameters<typeof customAgentsOf>[0];
  /** Custom agent definitions by id; overrides `config.customAgents` when given. */
  readonly customAgents?: Readonly<Record<string, CustomAgentLike>>;
  /** Built-in prompt overrides by id; overrides `config.agentPrompts` when given. */
  readonly agentPrompts?: Readonly<Record<string, AgentPromptOverrideLike>>;
}

export async function measureColdstart(options: MeasureColdstartOptions = {}): Promise<ColdstartBreakdown> {
  // Loaded lazily: this module is reachable from the plugin entry via
  // skills.ts, and o200k BPE must not load at plugin startup. The only
  // callers are measurement (tests/scripts), which await this function.
  const { countTokens } = await import('gpt-tokenizer');
  const customAgents = options.customAgents ?? customAgentsOf(options.config);
  const agentPrompts = options.agentPrompts ?? agentPromptsOf(options.config);
  const agents: Record<string, number> = {};
  for (const [id, agent] of Object.entries(GUILD_AGENTS)) {
    agents[id] =
      countTokens(agent.description) + countTokens(effectiveAgentSystem(agent.system, agentPrompts[id]));
  }
  // Charged conservatively like the opt-in built-ins: every definition a
  // config provides, enabled or not (plugin.ts only registers enabled ones,
  // but the definition text is still config surface a reviewer must budget).
  for (const [id, definition] of Object.entries(customAgents)) {
    if (Object.hasOwn(GUILD_AGENTS, id)) continue;
    agents[id] = countTokens(definition.description) + countTokens(definition.system);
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
