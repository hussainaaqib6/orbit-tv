import { describe, expect, it } from 'vitest';
import { chacha20, seal, open, sealSources, openSources } from '../src/core/secret';
import type { Source } from '../src/sources/types';

const hex = (b: Uint8Array) => [...b].map(x => x.toString(16).padStart(2, '0')).join('');

describe('ChaCha20', () => {
  // RFC 8439, section 2.4.2.
  it('matches the RFC 8439 test vector', () => {
    const key = new Uint8Array(32);
    for (let i = 0; i < 32; i++) key[i] = i;
    const nonce = new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0x4a, 0, 0, 0, 0]);
    const plaintext = new TextEncoder().encode(
      "Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.",
    );
    const out = chacha20(key, nonce, plaintext, 1);
    expect(hex(out.subarray(0, 16))).toBe('6e2e359a2568f98041ba0728dd0d6981');
    expect(out.length).toBe(plaintext.length);
  });
});

describe('seal / open', () => {
  it('round-trips a server URL and hides the plaintext', () => {
    const url = 'http://panel.example.com:8080';
    const sealed = seal(url);
    expect(sealed.startsWith('v1:')).toBe(true);
    expect(sealed).not.toContain('example.com');
    expect(open(sealed)).toBe(url);
  });

  it('leaves empty strings and old plaintext untouched', () => {
    expect(seal('')).toBe('');
    expect(open('')).toBe('');
    expect(open('http://legacy.example.com')).toBe('http://legacy.example.com');
  });

  it('seals the sensitive fields of a source and restores them', () => {
    const src: Source = {
      id: 'a', name: 'My TV', type: 'xtream', enabled: true,
      server: 'http://host:8080', user: 'bob', pass: 's3cret',
      counts: { live: 1, movies: 2, series: 3 },
    };
    const [sealed] = sealSources([src]);
    expect(sealed.name).toBe('My TV'); // non-secret fields stay readable
    expect(sealed.server).not.toBe(src.server);
    expect(sealed.pass).not.toBe(src.pass);
    const [opened] = openSources([sealed]);
    expect(opened).toEqual(src);
  });
});
