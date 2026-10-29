/**
 * Mantle SDK / viem clients for the active environment (lazy singletons)
 */

import { EvmClmmSdk } from '@byreal-io/byreal-evm-clmm-sdk';
import { createWalletClient, http, type Account, type PublicClient, type WalletClient } from 'viem';
import type { ChainContext } from '../core/chain.js';
import { chainNotAvailableError } from '../core/errors.js';
import { loadConfig } from '../auth/config.js';

let sdkInstance: EvmClmmSdk | undefined;

/** MANTLE_RPC_URL > config mantle_rpc_url > SDK deployment default */
export function getMantleRpcUrl(): string | undefined {
  if (process.env.MANTLE_RPC_URL) return process.env.MANTLE_RPC_URL;
  const configResult = loadConfig();
  return configResult.ok ? configResult.value.mantle_rpc_url : undefined;
}

export function getEvmSdk(ctx: ChainContext): EvmClmmSdk {
  if (sdkInstance) return sdkInstance;

  const deployment = ctx.env.mantle;
  if (!deployment || ctx.chain.evmChainId === undefined) {
    throw chainNotAvailableError(ctx.chain.name, ctx.env.name);
  }

  sdkInstance = new EvmClmmSdk({
    chainId: ctx.chain.evmChainId,
    profileId: deployment.sdkProfileId,
    rpcUrl: getMantleRpcUrl(),
  });
  return sdkInstance;
}

export function getPublicClient(ctx: ChainContext): PublicClient {
  return getEvmSdk(ctx).publicClient;
}

export function getWalletClient(ctx: ChainContext, account: Account): WalletClient {
  const sdk = getEvmSdk(ctx);
  return createWalletClient({
    account,
    chain: sdk.publicClient.chain,
    transport: http(sdk.chainConfig.rpcUrl),
  });
}
