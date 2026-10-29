/**
 * Chain resolution: solana stays the default; --chain > BYREAL_CHAIN > 0x
 * inference; addresses must match the chain; Mantle needs a deployment
 * (BYREAL_ENV) unless the command is local-only.
 */
import { describe, it, expect, afterEach } from 'vitest';

import { resolveChainContext, isEvmAddress, isSolanaAddress } from '../../src/core/chain.js';
import { getEnvProfile } from '../../src/core/env.js';
import { ByrealError } from '../../src/core/errors.js';

const SOL_POOL = '87pbGHxigtjdMovzkAAFEe8XFVTETjDomoEFfpSFd2yD';
const EVM_POOL = '0xfbef6196a76a470e2712c1098393310ecf8fa2e7';

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    return e instanceof ByrealError ? e.code : 'NOT_BYREAL_ERROR';
  }
  return undefined;
}

afterEach(() => {
  delete process.env.BYREAL_ENV;
  delete process.env.BYREAL_CHAIN;
});

describe('resolveChainContext', () => {
  it('defaults to solana with no flag, env or 0x hints', () => {
    expect(resolveChainContext({}, [SOL_POOL, undefined]).chain.name).toBe('solana');
  });

  it('infers mantle from a 0x address (when Mantle is deployed)', () => {
    process.env.BYREAL_ENV = 'perf';
    expect(resolveChainContext({}, [EVM_POOL]).chain.name).toBe('mantle');
  });

  it('prefers --chain over BYREAL_CHAIN', () => {
    process.env.BYREAL_ENV = 'perf';
    process.env.BYREAL_CHAIN = 'mantle';
    expect(resolveChainContext({ chain: 'solana' }).chain.name).toBe('solana');
    expect(resolveChainContext({}).chain.name).toBe('mantle');
  });

  it('rejects unknown chains and mismatched addresses', () => {
    process.env.BYREAL_ENV = 'perf';
    expect(codeOf(() => resolveChainContext({ chain: 'eth' }))).toBe('INVALID_CHAIN');
    expect(codeOf(() => resolveChainContext({ chain: 'solana' }, [EVM_POOL]))).toBe('CHAIN_MISMATCH');
    expect(codeOf(() => resolveChainContext({ chain: 'mantle' }, [SOL_POOL]))).toBe('CHAIN_MISMATCH');
  });

  it('refuses Mantle in prod unless the command is local-only', () => {
    expect(codeOf(() => resolveChainContext({ chain: 'mantle' }))).toBe('CHAIN_NOT_AVAILABLE');
    expect(resolveChainContext({ chain: 'mantle' }, [], { requireDeployment: false }).chain.name).toBe('mantle');
  });
});

describe('env profiles', () => {
  it('defaults to prod and falls back to prod for unknown values', () => {
    expect(getEnvProfile().name).toBe('prod');
    expect(getEnvProfile().mantle).toBeNull();
    process.env.BYREAL_ENV = 'nope';
    expect(getEnvProfile().name).toBe('prod');
  });

  it('perf pairs the perf host with the SDK test deployment', () => {
    process.env.BYREAL_ENV = 'PERF';
    const env = getEnvProfile();
    expect(env.apiBaseUrl).toBe('https://api2.bybit-perf-1.bybit.com');
    expect(env.mantle?.sdkProfileId).toBe('test');
  });
});

describe('address formats', () => {
  it('tells EVM and Solana addresses apart', () => {
    expect(isEvmAddress(EVM_POOL)).toBe(true);
    expect(isEvmAddress(SOL_POOL)).toBe(false);
    expect(isSolanaAddress(SOL_POOL)).toBe(true);
    expect(isSolanaAddress(EVM_POOL)).toBe(false);
  });
});
