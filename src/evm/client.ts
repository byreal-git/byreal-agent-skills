/**
 * Mantle SDK / viem clients for the active environment (lazy singletons)
 *
 * The public and wallet clients share one throttled transport (src/evm/rpc.ts)
 * so SDK reads, gas estimation and sends all stay under the RPC rate limit.
 */

import { EvmClmmSdk, resolveProfileConfig } from '@byreal-io/byreal-evm-clmm-sdk';
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  type Account,
  type Chain,
  type PublicClient,
  type Transport,
  type WalletClient,
} from 'viem';
import type { ChainContext } from '../core/chain.js';
import { chainNotAvailableError } from '../core/errors.js';
import { loadConfig } from '../auth/config.js';
import { throttledHttp, resolveRpcLimits } from './rpc.js';

interface MantleClients {
  sdk: EvmClmmSdk;
  chain: Chain;
  transport: Transport;
}

let clients: MantleClients | undefined;

/** MANTLE_RPC_URL > config mantle_rpc_url > SDK deployment default */
export function getMantleRpcUrl(): string | undefined {
  if (process.env.MANTLE_RPC_URL) return process.env.MANTLE_RPC_URL;
  const configResult = loadConfig();
  return configResult.ok ? configResult.value.mantle_rpc_url : undefined;
}

/** MANTLE_RPC_RPS > config mantle_rpc_rps (requests per second; 0 = no throttling) */
export function getMantleRpcRps(): number | undefined {
  const env = process.env.MANTLE_RPC_RPS;
  if (env !== undefined && env !== '') return Number(env);
  const configResult = loadConfig();
  return configResult.ok ? configResult.value.mantle_rpc_rps : undefined;
}

function getClients(ctx: ChainContext): MantleClients {
  if (clients) return clients;

  const deployment = ctx.env.mantle;
  if (!deployment || ctx.chain.evmChainId === undefined) {
    throw chainNotAvailableError(ctx.chain.name, ctx.env.name);
  }

  const config = resolveProfileConfig(deployment.sdkProfileId, { rpcUrl: getMantleRpcUrl() });
  const chain = defineChain({
    id: config.chainId,
    name: config.name,
    nativeCurrency: config.nativeCurrency,
    rpcUrls: { default: { http: [config.rpcUrl] } },
    blockExplorers: config.explorer ? { default: { name: `${config.name} Explorer`, url: config.explorer } } : undefined,
    contracts: config.contracts.multicall3 ? { multicall3: { address: config.contracts.multicall3 } } : undefined,
  });
  const transport = throttledHttp(config.rpcUrl, resolveRpcLimits(config.rpcUrl, getMantleRpcRps()), {
    onWait: ({ method, attempt, delayMs, reason }) => {
      if (process.env.DEBUG) console.error(`[DEBUG] RPC ${reason} on ${method}, retry ${attempt} in ${delayMs}ms`);
    },
  });
  const publicClient = createPublicClient({ chain, transport }) as PublicClient;

  clients = {
    sdk: new EvmClmmSdk({
      chainId: ctx.chain.evmChainId,
      profileId: deployment.sdkProfileId,
      rpcUrl: config.rpcUrl,
      publicClient,
    }),
    chain,
    transport,
  };
  return clients;
}

export function getEvmSdk(ctx: ChainContext): EvmClmmSdk {
  return getClients(ctx).sdk;
}

export function getPublicClient(ctx: ChainContext): PublicClient {
  return getClients(ctx).sdk.publicClient;
}

export function getWalletClient(ctx: ChainContext, account: Account): WalletClient {
  const { chain, transport } = getClients(ctx);
  return createWalletClient({ account, chain, transport });
}
