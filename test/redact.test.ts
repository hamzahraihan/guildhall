import { describe, expect, it } from 'vitest';
import { redactText, redactValue, REDACTED } from '../src/core/redact.ts';

describe('redaction', () => {
  it('redacts secret-named env values', () => {
    const env = { MY_API_KEY: 'supersecret123', NORMAL: 'visible' };
    const out = redactText('key is supersecret123 and visible', env);
    expect(out).toBe(`key is ${REDACTED} and visible`);
  });

  it('ignores short env values', () => {
    expect(redactText('a 1 b', { API_KEY: '1' })).toBe('a 1 b');
  });

  it('redacts known credential formats', () => {
    expect(redactText('token sk-abc12345xyz')).toBe(`token ${REDACTED}`);
    expect(redactText('gh ghp_abcdefghijklmnopqrstuvwx')).toBe(`gh ${REDACTED}`);
    expect(redactText('aws AKIAIOSFODNN7EXAMPLE')).toBe(`aws ${REDACTED}`);
    expect(redactText('slack xoxb-123-456-abc')).toBe(`slack ${REDACTED}`);
    expect(redactText('Authorization: Bearer abc.def.ghi')).toBe(`Authorization: Bearer ${REDACTED}`);
  });

  it('does not touch ordinary text', () => {
    expect(redactText('nothing secret here', { PATH: 'C:/bin' })).toBe('nothing secret here');
  });

  it('never hits a stale matcher when the env object is mutated between calls', () => {
    const env: Record<string, string | undefined> = { MY_API_KEY: 'supersecret123' };
    expect(redactText('supersecret123', env)).toBe(REDACTED);
    env.MY_API_KEY = 'othersecret456';
    expect(redactText('supersecret123', env)).toBe('supersecret123');
    expect(redactText('othersecret456', env)).toBe(REDACTED);
    // Renaming a key so it no longer looks secret scopes redaction likewise.
    delete env.MY_API_KEY;
    env.NORMAL = 'othersecret456';
    expect(redactText('othersecret456', env)).toBe('othersecret456');
    env.MY_TOKEN = 'othersecret456';
    expect(redactText('othersecret456', env)).toBe(REDACTED);
  });

  it('tracks mutations of process.env passed explicitly', () => {
    const name = 'GUILDHALL_TEST_SECRET_KEY';
    const previous = process.env[name];
    try {
      process.env[name] = 'firstsecretvalue';
      expect(redactText('firstsecretvalue', process.env)).toBe(REDACTED);
      process.env[name] = 'secondsecretvalue';
      expect(redactText('firstsecretvalue', process.env)).toBe('firstsecretvalue');
      expect(redactText('secondsecretvalue', process.env)).toBe(REDACTED);
    } finally {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    }
  });

  it('preserves entry order for overlapping secrets', () => {
    const env = { API_KEY: 'abcd1234', TOKEN: 'abcd12345' };
    expect(redactText('abcd12345', env)).toBe(`${REDACTED}5`);
  });

  it('reuses one env scan across every string in a deep value', () => {
    const env = { MY_API_KEY: 'supersecret123' };
    const value = { a: 'supersecret123', list: ['x supersecret123 y', { b: 'supersecret123' }] };
    expect(redactValue(value, env)).toEqual({
      a: REDACTED,
      list: [`x ${REDACTED} y`, { b: REDACTED }],
    });
    env.MY_API_KEY = 'rotatedsecret999';
    expect(redactValue(value, env)).toEqual(value);
    expect(redactValue({ a: 'rotatedsecret999' }, env)).toEqual({ a: REDACTED });
  });

  it('stays correct after env-cache churn beyond the bound (16 entries)', () => {
    for (let i = 0; i < 40; i++) {
      const env = { MY_API_KEY: `secretvalue${i}` };
      expect(redactText(`secretvalue${i}`, env)).toBe(REDACTED);
    }
    // Evicted fingerprints recompute to the same result as uncached.
    expect(redactText('secretvalue0', { MY_API_KEY: 'secretvalue0' })).toBe(REDACTED);
    expect(redactText('secretvalue39', { MY_API_KEY: 'secretvalue39' })).toBe(REDACTED);
    expect(redactText('secretvalue0', { MY_API_KEY: 'secretvalue39' })).toBe('secretvalue0');
  });

  it('deep-redacts values', () => {
    const value = { note: 'sk-abc12345xyz', list: ['ghp_abcdefghijklmnopqrstuvwx', 42], nested: { ok: true } };
    expect(redactValue(value)).toEqual({
      note: REDACTED,
      list: [REDACTED, 42],
      nested: { ok: true },
    });
  });
});
