/**
 * Trust graduation config (backlog #3 remainder, decision B): the additive
 * `trust.graduation` section ({minRuns?, minSuccessRate?}). Optional keys only;
 * unset keeps every existing config object unchanged. This file pins parsing,
 * validation, resolution and schema parity; the behavior lives in its consumer.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { resolveGuildhallConfig } from '../src/core/config.ts';

const schema = JSON.parse(
  readFileSync(fileURLToPath(new URL('../guildhall.schema.json', import.meta.url)), 'utf8'),
) as { $defs: Record<string, Record<string, unknown>> };

function resolveText(text: string): ReturnType<typeof resolveGuildhallConfig> {
  return resolveGuildhallConfig([{ source: 'c.jsonc', text }]);
}

describe('trust.graduation config', () => {
  it('leaves trust absent (observably undefined) when unset', () => {
    const { config } = resolveText('{}');
    expect(config.trust).toBeUndefined();
  });

  it('resolves minRuns and minSuccessRate exactly', () => {
    const { config } = resolveText(
      '{ "trust": { "graduation": { "minRuns": 3, "minSuccessRate": 0.8 } } }',
    );
    expect(config.trust).toEqual({ graduation: { minRuns: 3, minSuccessRate: 0.8 } });
  });

  it('resolves minRuns alone without minSuccessRate', () => {
    const { config } = resolveText('{ "trust": { "graduation": { "minRuns": 2 } } }');
    expect(config.trust).toEqual({ graduation: { minRuns: 2 } });
    expect(config.trust?.graduation?.minSuccessRate).toBeUndefined();
  });

  it('rejects non-positive-integer minRuns naming trust.graduation.minRuns', () => {
    for (const bad of ['0', '-1', '2.5', '"3"']) {
      expect(() => resolveText(`{ "trust": { "graduation": { "minRuns": ${bad} } } }`)).toThrow(
        /trust\.graduation\.minRuns/,
      );
    }
  });

  it('rejects out-of-range or mistyped minSuccessRate naming trust.graduation.minSuccessRate', () => {
    for (const bad of ['1.5', '-0.1', '"0.8"', 'null']) {
      expect(() =>
        resolveText(`{ "trust": { "graduation": { "minSuccessRate": ${bad} } } }`),
      ).toThrow(/trust\.graduation\.minSuccessRate/);
    }
  });

  it('warns on unknown graduation keys', () => {
    const { warnings } = resolveText('{ "trust": { "graduation": { "bogus": 1 } } }');
    expect(warnings.some((warning) => warning.includes('"trust.graduation.bogus"'))).toBe(true);
  });

  it('a preset entry can set trust.graduation', () => {
    const { config } = resolveText(
      '{ "preset": "strict", "presets": { "strict": { "trust": { "graduation": { "minRuns": 5, "minSuccessRate": 1 } } } } }',
    );
    expect(config.trust).toEqual({ graduation: { minRuns: 5, minSuccessRate: 1 } });
    expect(config.preset).toBe('strict');
  });
});

describe('guildhall.schema.json trust.graduation parity', () => {
  it('declares the graduation object with both ranges and no extra keys', () => {
    const trust = schema.$defs['trust']!;
    expect(trust['additionalProperties']).toBe(false);
    const graduation = (trust['properties'] as Record<string, unknown>)['graduation'] as {
      type?: string;
      additionalProperties?: boolean;
      properties?: Record<string, { type?: string; minimum?: number; maximum?: number }>;
    };
    expect(graduation).toBeDefined();
    expect(graduation.type).toBe('object');
    expect(graduation.additionalProperties).toBe(false);
    expect(graduation.properties?.['minRuns']).toMatchObject({ type: 'integer', minimum: 1 });
    expect(graduation.properties?.['minSuccessRate']).toMatchObject({
      type: 'number',
      minimum: 0,
      maximum: 1,
    });
  });
});
