import { describe, it, expect, vi } from 'vitest';
import { resolveGA4Client } from './analytics';

describe('resolveGA4Client', () => {
  it('returns the module directly when initialize is a top-level function', () => {
    const client = { initialize: vi.fn(), send: vi.fn(), event: vi.fn() };
    expect(resolveGA4Client(client)).toBe(client);
  });

  it('unwraps nested default export produced by Vite 8 / Rolldown CJS interop', () => {
    const inner = { initialize: vi.fn(), send: vi.fn(), event: vi.fn() };
    const wrapped = { __esModule: true, default: inner, ReactGAImplementation: vi.fn() };
    expect(resolveGA4Client(wrapped)).toBe(inner);
  });

  it('returns null for invalid or missing exports instead of throwing', () => {
    expect(resolveGA4Client(null)).toBeNull();
    expect(resolveGA4Client({})).toBeNull();
    expect(resolveGA4Client({ default: {} })).toBeNull();
  });
});
