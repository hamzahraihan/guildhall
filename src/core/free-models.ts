/**
 * Free-model visibility (backlog #9): classify configured model refs by the
 * host's pricing registry and report the paid / unpriced ones.
 *
 * WARN-ONLY by explicit user decision: nothing here filters, drops or
 * mutates a configured model. A paid model still dispatches; Guildhall only
 * reports it. Unknown pricing (no registry entry, empty cost, registry
 * unavailable) is kept and reported as unknown, never treated as paid.
 *
 * Pure module: no host imports, no I/O. The adapter supplies the pricing
 * lookup (the host's `model.list()`); its classify function is keyed by the
 * bare `provider/model` ref (the `#variant` suffix is the caller's to strip),
 * while report entries keep the configured string verbatim.
 */

/** Pricing verdict for one model's host cost entries. */
export type ModelCostClass = 'free' | 'paid' | 'unknown';

/** One configured model ref and the config path it was declared at. */
export interface ConfiguredModelRef {
  readonly path: string;
  readonly model: string;
}

/** Paid / unpriced configured model refs; both lists empty when everything is free. */
export interface ConfiguredModelReport {
  readonly paid: readonly ConfiguredModelRef[];
  readonly unknown: readonly ConfiguredModelRef[];
}

/**
 * Classify a host model cost array: absent/non-array/empty = unknown (the
 * registry does not price it); every entry's input/output/cache.read/
 * cache.write all zero (missing numeric fields count as 0) = free; any
 * nonzero field = paid. A field that is present but not a finite number
 * makes the verdict unknown rather than guessing free.
 */
export function classifyModelCost(cost: unknown): ModelCostClass {
  if (!Array.isArray(cost) || cost.length === 0) return 'unknown';
  let sawUnknown = false;
  for (const entry of cost) {
    if (typeof entry !== 'object' || entry === null) {
      sawUnknown = true;
      continue;
    }
    const record = entry as Record<string, unknown>;
    const cache =
      typeof record['cache'] === 'object' && record['cache'] !== null
        ? (record['cache'] as Record<string, unknown>)
        : {};
    for (const field of [record['input'], record['output'], cache['read'], cache['write']]) {
      if (field === undefined) continue; // missing numeric field = 0
      if (typeof field !== 'number' || !Number.isFinite(field)) {
        sawUnknown = true;
        continue;
      }
      if (field !== 0) return 'paid';
    }
  }
  return sawUnknown ? 'unknown' : 'free';
}

/**
 * Structural subset of the resolved config that names models. Kept loose
 * (values are normalized at runtime, not trusted) so hand-built fixtures and
 * the real GuildhallConfig both fit; only the model-bearing fields are read.
 */
export interface ConfiguredModelsConfigLike {
  readonly tiers?: Readonly<Record<string, unknown>> | undefined;
  readonly agentModelChains?: Readonly<Record<string, unknown>> | undefined;
  readonly customAgents?: Readonly<Record<string, { readonly model?: unknown } | undefined>> | undefined;
}

/** The models list of one tier entry: a bare array or the `{models}` object form. */
function tierModelsOf(value: unknown): readonly unknown[] | undefined {
  if (Array.isArray(value)) return value;
  if (typeof value === 'object' && value !== null) {
    const models = (value as Record<string, unknown>)['models'];
    if (Array.isArray(models)) return models;
  }
  return undefined;
}

/** Non-empty string entries of a chain value (a scalar counts as one entry). */
function chainStringsOf(value: unknown): readonly string[] {
  if (typeof value === 'string') return value === '' ? [] : [value];
  if (Array.isArray(value)) {
    return value.filter((entry): entry is string => typeof entry === 'string' && entry !== '');
  }
  return [];
}

/**
 * Walk every configured model ref in `config` and classify it through
 * `classifyByRef` (keyed by the bare `provider/model` ref; the configured
 * string, `#variant` suffix included, is what gets reported). Sources and
 * report paths: `tiers.<tier>.models[i]` (array and `{models}` form alike),
 * `agents.<id>.model[i]` for agent chains, and `agents.<id>.model` for a
 * custom agent definition's model. Identical (path, model) pairs are
 * reported once. A ref the lookup does not know is reported as unknown.
 * Never mutates the config.
 */
export function analyzeConfiguredModels(
  config: ConfiguredModelsConfigLike | null | undefined,
  classifyByRef: (model: string) => ModelCostClass | undefined,
): ConfiguredModelReport {
  const paid: ConfiguredModelRef[] = [];
  const unknown: ConfiguredModelRef[] = [];
  if (!config) return { paid, unknown };
  const seen = new Set<string>();
  const consider = (path: string, model: string): void => {
    const key = `${path}\0${model}`;
    if (seen.has(key)) return;
    seen.add(key);
    const verdict = classifyByRef(model) ?? 'unknown';
    if (verdict === 'paid') paid.push({ path, model });
    else if (verdict === 'unknown') unknown.push({ path, model });
  };
  for (const [tier, entry] of Object.entries(config.tiers ?? {})) {
    const models = tierModelsOf(entry);
    if (!models) continue;
    models.forEach((model, index) => {
      if (typeof model === 'string' && model !== '') consider(`tiers.${tier}.models[${index}]`, model);
    });
  }
  for (const [agent, chain] of Object.entries(config.agentModelChains ?? {})) {
    chainStringsOf(chain).forEach((model, index) => consider(`agents.${agent}.model[${index}]`, model));
  }
  for (const [agent, definition] of Object.entries(config.customAgents ?? {})) {
    const model = definition?.model;
    if (typeof model === 'string' && model !== '') {
      consider(`agents.${agent}.model`, model);
    } else if (Array.isArray(model)) {
      chainStringsOf(model).forEach((entry, index) => consider(`agents.${agent}.model[${index}]`, entry));
    }
  }
  return { paid, unknown };
}
