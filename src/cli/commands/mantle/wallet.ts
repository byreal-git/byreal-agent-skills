/**
 * Mantle wallet command handlers (address / info / balance / set / reset)
 */

import { formatUnits } from 'viem';
import type { ChainContext } from '../../../core/chain.js';
import type { OutputFormat } from '../../../core/types.js';
import {
  resolveEvmAccount,
  resolveEvmAddress,
  parseEvmPrivateKey,
  saveEvmPrivateKey,
  deleteEvmKey,
} from '../../../auth/evm-key.js';
import { getConfigPath } from '../../../auth/config.js';
import { apiV3 } from '../../../api/v3.js';
import { outputJson, outputWalletAddress, formatUsd } from '../../output/formatters.js';
import {
  outputMantleKeyValue,
  outputMantleWalletBalance,
  type MantleBalanceRow,
} from '../../output/mantle-formatters.js';
import { exitWithError } from '../../chain.js';

export function mantleWalletAddress(ctx: ChainContext, format: OutputFormat): void {
  const startTime = Date.now();
  const result = resolveEvmAddress();
  if (!result.ok) exitWithError(result.error, format);

  const { address, source } = result.value;
  if (format === 'json') {
    outputJson({ chain: ctx.chain.name, chainId: ctx.chain.evmChainId, address, source: source.source, source_label: source.label }, startTime);
  } else {
    outputWalletAddress(address, `${source.label} [mantle]`);
  }
}

export function mantleWalletInfo(ctx: ChainContext, format: OutputFormat): void {
  const startTime = Date.now();
  const result = resolveEvmAccount();
  if (!result.ok) exitWithError(result.error, format);

  const { address, source } = result.value;
  const info = {
    chain: ctx.chain.name,
    chainId: ctx.chain.evmChainId,
    address,
    source: source.source,
    source_label: source.label,
    keypair_path: source.path,
    config_path: getConfigPath(),
    explorer: ctx.chain.explorerAddressUrl(address),
  };
  if (format === 'json') {
    outputJson(info, startTime);
  } else {
    outputMantleKeyValue('Wallet Information', ctx.env.name, [
      ['Address', info.address],
      ['Source', info.source_label],
      ['Key Path', info.keypair_path],
      ['Config Path', info.config_path],
      ['Explorer', info.explorer],
    ]);
  }
}

export async function mantleWalletBalance(ctx: ChainContext, format: OutputFormat): Promise<void> {
  const startTime = Date.now();
  const addrResult = resolveEvmAddress();
  if (!addrResult.ok) exitWithError(addrResult.error, format);
  const { address } = addrResult.value;

  try {
    const { getTokenList, readBalances, NATIVE_TOKEN_ADDRESS } = await import('../../../evm/tokens.js');
    const list = await getTokenList(ctx);
    const erc20 = [...list.keys()].filter((a) => a !== NATIVE_TOKEN_ADDRESS);
    const balances = await readBalances(ctx, address, [NATIVE_TOKEN_ADDRESS, ...erc20]);

    const held = erc20.filter((a) => (balances.get(a) ?? 0n) > 0n);
    let prices: Record<string, number> = {};
    const priceResult = await apiV3.getTokenPrices([NATIVE_TOKEN_ADDRESS, ...held]);
    if (priceResult.ok) prices = priceResult.value;

    const row = (token: string, symbol: string, decimals: number, raw: bigint, isNative: boolean): MantleBalanceRow => {
      const amount = formatUnits(raw, decimals);
      const price = prices[token] ?? 0;
      return {
        token,
        symbol,
        amount,
        amount_raw: raw.toString(),
        decimals,
        is_native: isNative,
        price_usd: price > 0 ? price : undefined,
        amount_usd: price > 0 ? formatUsd(parseFloat(amount) * price) : undefined,
      };
    };

    const native = row(NATIVE_TOKEN_ADDRESS, ctx.chain.nativeSymbol, 18, balances.get(NATIVE_TOKEN_ADDRESS) ?? 0n, true);
    const tokens = held.map((a) => {
      const meta = list.get(a)!;
      return row(a, meta.symbol, meta.decimals, balances.get(a) ?? 0n, false);
    });
    const totalUsd = [native, ...tokens].reduce((sum, r) => sum + (r.price_usd ?? 0) * parseFloat(r.amount), 0);

    if (format === 'json') {
      outputJson(
        { chain: ctx.chain.name, chainId: ctx.chain.evmChainId, address, balance: { native, tokens }, totalUsd: formatUsd(totalUsd) },
        startTime,
      );
    } else {
      outputMantleWalletBalance({ address, native, tokens }, ctx.env.name);
    }
  } catch (e) {
    exitWithError(e, format);
  }
}

export function mantleWalletSet(ctx: ChainContext, privateKey: string, format: OutputFormat): void {
  const startTime = Date.now();
  const parsed = parseEvmPrivateKey(privateKey);
  if (!parsed.ok) exitWithError(parsed.error, format);

  const saved = saveEvmPrivateKey(parsed.value);
  if (!saved.ok) exitWithError(saved.error, format);

  if (format === 'json') {
    outputJson(
      {
        chain: ctx.chain.name,
        chainId: ctx.chain.evmChainId,
        keypair_path: saved.value.keyPath,
        config_path: getConfigPath(),
        address: saved.value.address,
      },
      startTime,
    );
  } else {
    console.log(`\nMantle (EVM) key configured successfully.`);
    console.log(`  Path: ${saved.value.keyPath}`);
    console.log(`  Config: ${getConfigPath()}`);
    console.log(`  Address: ${saved.value.address}`);
  }
}

export function mantleWalletReset(ctx: ChainContext, format: OutputFormat): void {
  const startTime = Date.now();
  const result = deleteEvmKey();
  if (!result.ok) exitWithError(result.error, format);

  if (format === 'json') {
    outputJson({ chain: ctx.chain.name, reset: true, message: 'Mantle (EVM) key configuration has been removed' }, startTime);
  } else {
    console.log('\nMantle (EVM) key configuration has been reset.');
    console.log('  The Solana keypair is untouched.');
  }
}
