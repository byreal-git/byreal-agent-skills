/**
 * Chain registry and per-command chain resolution
 *
 * Solana stays the default: without --chain / BYREAL_CHAIN and without
 * 0x-address arguments, every command takes exactly the pre-multichain path.
 */

import { getEnvProfile, type EnvProfile } from './env.js';
import {
  invalidChainError,
  chainMismatchError,
  chainNotAvailableError,
} from './errors.js';

export type ChainName = 'solana' | 'mantle';
export type ChainFamily = 'solana' | 'evm';

export interface ChainSpec {
  name: ChainName;
  family: ChainFamily;
  /** Chain id used by the v3 multi-chain API (solana = 0, mantle = 5000) */
  apiChainId: number;
  /** EVM chain id (EVM family only) */
  evmChainId?: number;
  nativeSymbol: string;
  explorerTxUrl(hash: string): string;
  explorerAddressUrl(address: string): string;
}

export const CHAINS: Record<ChainName, ChainSpec> = {
  solana: {
    name: 'solana',
    family: 'solana',
    apiChainId: 0,
    nativeSymbol: 'SOL',
    explorerTxUrl: (hash) => `https://solscan.io/tx/${hash}`,
    explorerAddressUrl: (address) => `https://solscan.io/account/${address}`,
  },
  mantle: {
    name: 'mantle',
    family: 'evm',
    apiChainId: 5000,
    evmChainId: 5000,
    nativeSymbol: 'MNT',
    explorerTxUrl: (hash) => `https://mantlescan.xyz/tx/${hash}`,
    explorerAddressUrl: (address) => `https://mantlescan.xyz/address/${address}`,
  },
};

export const CHAIN_NAMES = Object.keys(CHAINS) as ChainName[];

const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const SOLANA_ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export function isEvmAddress(value: string): boolean {
  return EVM_ADDRESS_RE.test(value);
}

export function isSolanaAddress(value: string): boolean {
  return SOLANA_ADDRESS_RE.test(value);
}

export function isChainName(value: string): value is ChainName {
  return Object.prototype.hasOwnProperty.call(CHAINS, value);
}

export interface ChainContext {
  chain: ChainSpec;
  env: EnvProfile;
}

/** Explicitly requested chain (--chain, then BYREAL_CHAIN), if any */
export function getRequestedChain(globalOpts: { chain?: string }): string | undefined {
  const raw = globalOpts.chain ?? process.env.BYREAL_CHAIN;
  return raw !== undefined && raw.trim() !== '' ? raw.trim() : undefined;
}

/**
 * Resolve the chain for one command invocation.
 *
 * Precedence: --chain > BYREAL_CHAIN > 0x-address inference > solana.
 * `addressHints` are the command's address-like arguments (pool, mint,
 * wallet…): they drive inference and must match the resolved chain.
 * Inference only turns inputs that always failed on Solana (0x addresses)
 * into Mantle calls; it never changes a call that worked before.
 */
export function resolveChainContext(
  globalOpts: { chain?: string },
  addressHints: Array<string | undefined> = [],
  options: { requireDeployment?: boolean } = {},
): ChainContext {
  const hints = addressHints.filter((h): h is string => typeof h === 'string' && h.length > 0);

  let name: ChainName;
  const requested = getRequestedChain(globalOpts);
  if (requested !== undefined) {
    const normalized = requested.toLowerCase();
    if (!isChainName(normalized)) throw invalidChainError(requested);
    name = normalized;
  } else {
    name = hints.some(isEvmAddress) ? 'mantle' : 'solana';
  }

  const chain = CHAINS[name];
  for (const hint of hints) {
    const mismatch = chain.family === 'evm' ? isSolanaAddress(hint) : isEvmAddress(hint);
    if (mismatch) throw chainMismatchError(name, hint);
  }

  // Local-only commands (wallet address / set / reset) work without a deployment
  const env = getEnvProfile();
  if (options.requireDeployment !== false && chain.family === 'evm' && !env.mantle) {
    throw chainNotAvailableError(name, env.name);
  }

  return { chain, env };
}
