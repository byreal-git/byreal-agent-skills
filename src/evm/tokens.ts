/**
 * Mantle token metadata, balances and allowances
 *
 * EVM has no "list all token accounts" RPC: balances are read for the
 * backend token list via Multicall3 balanceOf (batches of 100, allowFailure),
 * the same way the frontend does it.
 */

import { erc20Abi, formatUnits, type Address } from 'viem';
import type { ChainContext } from '../core/chain.js';
import { apiV3 } from '../api/v3.js';
import { getEvmSdk, getPublicClient } from './client.js';
import { toEvmError } from './errors.js';

/** Native MNT in Router V2 requests and the backend token list */
export const NATIVE_TOKEN_ADDRESS = '0x0000000000000000000000000000000000000000';

const MULTICALL_BATCH = 100;

export interface EvmTokenMeta {
  /** Lower-case address */
  address: string;
  symbol: string;
  name?: string;
  decimals: number;
  priceUsd?: number;
}

export function getWrappedNativeAddress(ctx: ChainContext): string {
  return getEvmSdk(ctx).contracts.weth.toLowerCase();
}

/**
 * The backend lists WMNT as "MNT" and native MNT as "XMNT"; show them as
 * "WMNT" and "MNT" so agents do not confuse the ERC-20 with the gas token.
 */
export function displaySymbol(ctx: ChainContext, address: string, symbol: string): string {
  const addr = address.toLowerCase();
  if (addr === NATIVE_TOKEN_ADDRESS) return ctx.chain.nativeSymbol;
  if (addr === getWrappedNativeAddress(ctx)) return `W${ctx.chain.nativeSymbol}`;
  return symbol;
}

let tokenListCache: Map<string, EvmTokenMeta> | undefined;

/** Backend token list for the chain, keyed by lower-case address (cached per process) */
export async function getTokenList(ctx: ChainContext): Promise<Map<string, EvmTokenMeta>> {
  if (tokenListCache) return tokenListCache;
  const result = await apiV3.listAllTokens(ctx.chain);
  if (!result.ok) throw result.error;
  const map = new Map<string, EvmTokenMeta>();
  for (const t of result.value) {
    const address = t.mint.toLowerCase();
    map.set(address, {
      address,
      symbol: displaySymbol(ctx, address, t.symbol),
      name: t.name,
      decimals: t.decimals,
      priceUsd: t.price_usd,
    });
  }
  tokenListCache = map;
  return map;
}

/**
 * Metadata for specific tokens: backend list first, then on-chain
 * symbol/decimals for anything missing. Native MNT = 18 decimals.
 */
export async function resolveTokenMeta(ctx: ChainContext, addresses: string[]): Promise<Map<string, EvmTokenMeta>> {
  const wanted = [...new Set(addresses.map((a) => a.toLowerCase()))];
  const out = new Map<string, EvmTokenMeta>();
  let list: Map<string, EvmTokenMeta> | undefined;
  try {
    list = await getTokenList(ctx);
  } catch {
    list = undefined;
  }

  const missing: string[] = [];
  for (const addr of wanted) {
    if (addr === NATIVE_TOKEN_ADDRESS) {
      out.set(addr, { address: addr, symbol: ctx.chain.nativeSymbol, name: 'Mantle', decimals: 18, priceUsd: list?.get(addr)?.priceUsd });
      continue;
    }
    const hit = list?.get(addr);
    if (hit) out.set(addr, hit);
    else missing.push(addr);
  }

  if (missing.length > 0) {
    try {
      const infos = await getEvmSdk(ctx).chain.getTokenInfoList(missing as Address[]);
      for (const info of infos) {
        const addr = info.address.toLowerCase();
        out.set(addr, { address: addr, symbol: displaySymbol(ctx, addr, info.symbol), name: info.name, decimals: info.decimals });
      }
    } catch (e) {
      throw toEvmError(e);
    }
  }
  return out;
}

/** ERC-20 balances via Multicall3 (failed calls count as 0); native via getBalance */
export async function readBalances(ctx: ChainContext, owner: string, tokens: string[]): Promise<Map<string, bigint>> {
  const client = getPublicClient(ctx);
  const ownerAddr = owner as Address;
  const balances = new Map<string, bigint>();
  const erc20 = [...new Set(tokens.map((t) => t.toLowerCase()))].filter((t) => t !== NATIVE_TOKEN_ADDRESS);

  try {
    if (tokens.some((t) => t.toLowerCase() === NATIVE_TOKEN_ADDRESS)) {
      balances.set(NATIVE_TOKEN_ADDRESS, await client.getBalance({ address: ownerAddr }));
    }
    for (let i = 0; i < erc20.length; i += MULTICALL_BATCH) {
      const batch = erc20.slice(i, i + MULTICALL_BATCH);
      const results = await client.multicall({
        allowFailure: true,
        contracts: batch.map((token) => ({
          address: token as Address,
          abi: erc20Abi,
          functionName: 'balanceOf' as const,
          args: [ownerAddr] as const,
        })),
      });
      batch.forEach((token, j) => {
        const r = results[j];
        balances.set(token, r.status === 'success' ? (r.result as bigint) : 0n);
      });
    }
  } catch (e) {
    throw toEvmError(e);
  }
  return balances;
}

/** ERC-20 allowances owner → spender via Multicall3 */
export async function readAllowances(
  ctx: ChainContext,
  owner: string,
  spender: string,
  tokens: string[],
): Promise<Map<string, bigint>> {
  const client = getPublicClient(ctx);
  const erc20 = [...new Set(tokens.map((t) => t.toLowerCase()))].filter((t) => t !== NATIVE_TOKEN_ADDRESS);
  const out = new Map<string, bigint>();
  if (erc20.length === 0) return out;
  try {
    const results = await client.multicall({
      allowFailure: true,
      contracts: erc20.map((token) => ({
        address: token as Address,
        abi: erc20Abi,
        functionName: 'allowance' as const,
        args: [owner as Address, spender as Address] as const,
      })),
    });
    erc20.forEach((token, j) => {
      const r = results[j];
      out.set(token, r.status === 'success' ? (r.result as bigint) : 0n);
    });
  } catch (e) {
    throw toEvmError(e);
  }
  return out;
}

/** Raw → UI string without trailing zeros */
export function formatTokenAmount(raw: bigint, decimals: number): string {
  return formatUnits(raw, decimals);
}
