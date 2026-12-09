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

  it('deep-redacts values', () => {
    const value = { note: 'sk-abc12345xyz', list: ['ghp_abcdefghijklmnopqrstuvwx', 42], nested: { ok: true } };
    expect(redactValue(value)).toEqual({
      note: REDACTED,
      list: [REDACTED, 42],
      nested: { ok: true },
    });
  });
});
