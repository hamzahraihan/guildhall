/**
 * Free-model visibility (backlog #9): cost classification and the
 * configured-model walk. Warn-only by explicit user decision: nothing here
 * filters or mutates a configured model, and unknown pricing is kept.
 */
import { describe, expect, it } from 'vitest';
import {
  analyzeConfiguredModels,
  classifyModelCost,
  type ConfiguredModelReport,
  type ModelCostClass,
} from '../src/core/free-models.ts';
import { resolveGuildhallConfig } from '../src/core/config.ts';

const FREE_COST = [{ input: 0, output: 0, cache: { read: 0, write: 0 } }];

describe('classifyModelCost', () => {
  it('treats an absent, non-array or empty cost as unknown', () => {
    expect(classifyModelCost(undefined)).toBe('unknown');
    expect(classifyModelCost(null)).toBe('unknown');
    expect(classifyModelCost('free')).toBe('unknown');
    expect(classifyModelCost([])).toBe('unknown');
  });

  it('classifies all-zero entries as free', () => {
    expect(classifyModelCost(FREE_COST)).toBe('free');
  });

  it('treats missing numeric fields as zero', () => {
    expect(classifyModelCost([{}])).toBe('free');
    expect(classifyModelCost([{ input: 0 }])).toBe('free');
    expect(classifyModelCost([{ cache: {} }])).toBe('free');
  });

  it('classifies any nonzero field as paid', () => {
    expect(classifyModelCost([{ input: 1, output: 0, cache: { read: 0, write: 0 } }])).toBe('paid');
    expect(classifyModelCost([{ input: 0, output: 0.5, cache: { read: 0, write: 0 } }])).toBe('paid');
    expect(classifyModelCost([{ input: 0, output: 0, cache: { read: 2, write: 0 } }])).toBe('paid');
    expect(classifyModelCost([{ input: 0, output: 0, cache: { read: 0, write: 7 } }])).toBe('paid');
  });

  it('is paid when any entry of a multi-entry cost is nonzero', () => {
    expect(classifyModelCost([...FREE_COST, { input: 3, output: 15, cache: { read: 1, write: 1 } }])).toBe('paid');
    expect(classifyModelCost([...FREE_COST, ...FREE_COST])).toBe('free');
  });

  it('reports unknown rather than free for a cost it cannot read', () => {
    expect(classifyModelCost([{ input: Number.NaN }])).toBe('unknown');
    expect(classifyModelCost(['free'])).toBe('unknown');
  });
});

describe('analyzeConfiguredModels', () => {
  const classifyAll = (verdict: ModelCostClass) => () => verdict;

  it('returns an empty report for an empty config', () => {
    expect(analyzeConfiguredModels({}, classifyAll('paid'))).toEqual({ paid: [], unknown: [] });
    expect(analyzeConfiguredModels(undefined, classifyAll('paid'))).toEqual({ paid: [], unknown: [] });
  });

  it('walks tier chains in both array and object form, naming the models path', () => {
    const report = analyzeConfiguredModels(
      {
        tiers: {
          fast: ['p/free-a', 'p/paid-a'],
          deep: { models: ['p/free-b'] },
        },
      },
      (ref) => (ref.includes('paid') ? 'paid' : 'free'),
    );
    expect(report.paid).toEqual([{ path: 'tiers.fast.models[1]', model: 'p/paid-a' }]);
    expect(report.unknown).toEqual([]);
  });

  it('walks built-in agent chains with indexed paths', () => {
    const report = analyzeConfiguredModels(
      { agentModelChains: { construct: ['p/a#high', 'p/b'] } },
      (ref) => (ref.startsWith('p/a') ? 'paid' : 'free'),
    );
    expect(report.paid).toEqual([{ path: 'agents.construct.model[0]', model: 'p/a#high' }]);
    expect(report.unknown).toEqual([]);
  });

  it('walks custom agent models', () => {
    const report = analyzeConfiguredModels(
      { customAgents: { helper: { model: 'p/mystery' } } },
      () => 'unknown',
    );
    expect(report.paid).toEqual([]);
    expect(report.unknown).toEqual([{ path: 'agents.helper.model', model: 'p/mystery' }]);
  });

  it('keeps the configured variant suffix in the reported model string', () => {
    const seen: string[] = [];
    const report = analyzeConfiguredModels({ agentModelChains: { scout: ['p/m#low'] } }, (ref) => {
      seen.push(ref);
      // The lookup is the caller's job to key by bare ref; the report keeps
      // the configured string verbatim.
      return ref.split('#')[0] === 'p/m' ? 'free' : 'unknown';
    });
    expect(seen).toEqual(['p/m#low']);
    expect(report).toEqual({ paid: [], unknown: [] });
  });

  it('classifies an unregistered ref as unknown (kept, never assumed free)', () => {
    const report = analyzeConfiguredModels({ agentModelChains: { scout: ['p/gone'] } }, () => undefined);
    expect(report).toEqual({ paid: [], unknown: [{ path: 'agents.scout.model[0]', model: 'p/gone' }] });
  });

  it('dedupes identical (path, model) pairs', () => {
    // Both sources name the same indexed path for the same model.
    const report = analyzeConfiguredModels(
      { agentModelChains: { x: ['p/a'] }, customAgents: { x: { model: ['p/a'] } } },
      () => 'paid',
    );
    expect(report.paid).toEqual([{ path: 'agents.x.model[0]', model: 'p/a' }]);
  });

  it('never mutates the config it reads', () => {
    const config = {
      tiers: { fast: ['p/a'], deep: { models: ['p/b'] } },
      agentModelChains: { construct: ['p/c'] },
      customAgents: { helper: { model: 'p/d' } },
    };
    const before = JSON.stringify(config);
    analyzeConfiguredModels(config, () => 'paid');
    expect(JSON.stringify(config)).toBe(before);
  });

  it('reads a real resolved config: preset chains under their resolved paths', () => {
    const { config } = resolveGuildhallConfig([
      {
        source: 'probe.jsonc',
        text: JSON.stringify({
          preset: 'demo',
          presets: {
            demo: {
              tiers: { fast: ['p/tier-model'] },
              agents: {
                construct: { model: ['p/head#high', 'p/tail'] },
                helper: { description: 'h', system: 's', model: 'p/custom' },
              },
            },
          },
        }),
      },
    ]);
    const report = analyzeConfiguredModels(config, () => 'paid');
    expect(report.paid).toEqual([
      { path: 'tiers.fast.models[0]', model: 'p/tier-model' },
      { path: 'agents.construct.model[0]', model: 'p/head#high' },
      { path: 'agents.construct.model[1]', model: 'p/tail#high' },
      { path: 'agents.helper.model[0]', model: 'p/custom' },
      { path: 'agents.helper.model', model: 'p/custom' },
    ]);
    expect(report.unknown).toEqual([]);
  });
});

describe('warn-only contract', () => {
  it('exposes no filtering or config-rewriting API', async () => {
    const module = await import('../src/core/free-models.ts');
    expect(Object.keys(module).sort()).toEqual(['analyzeConfiguredModels', 'classifyModelCost']);
  });

  it('reports paid models without removing them from the report walk', () => {
    const report: ConfiguredModelReport = analyzeConfiguredModels(
      { agentModelChains: { construct: ['p/paid', 'p/free'] } },
      (ref) => (ref === 'p/paid' ? 'paid' : 'free'),
    );
    expect(report.paid).toHaveLength(1);
    expect(report.unknown).toHaveLength(0);
  });
});
