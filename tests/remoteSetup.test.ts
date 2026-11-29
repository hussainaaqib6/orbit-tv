import { describe, expect, it } from 'vitest';
import { mailboxes, seal, open } from '../src/services/remoteSetup';

describe('remote set-up messages', () => {
  it('round-trips a login with the right code only', async () => {
    const msg = await seal('ABCDE23456', { server: 'http://x', user: 'u', pass: 'p' });
    expect(msg.startsWith('m8k1:')).toBe(true);
    expect(await open('ABCDE23456', msg)).toEqual({ server: 'http://x', user: 'u', pass: 'p' });
    expect(await open('ABCDE23457', msg)).toBeNull();
  });
  it('gives each code its own mailboxes', async () => {
    const a = await mailboxes('ABCDE23456'), b = await mailboxes('ABCDE23457');
    expect(a.inbox).not.toBe(b.inbox);
    expect(a.inbox).not.toBe(a.replies);
    expect(a.inbox).toMatch(/^m8k-[0-9a-f]{28}$/);
  });
});
