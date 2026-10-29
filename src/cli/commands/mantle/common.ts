/**
 * Shared helpers for Mantle write commands
 *
 * Every write builds an ordered transaction list (approves + main), then:
 * - --dry-run:     preview + approvals + gas estimate + balance warnings
 * - --unsigned-tx: ordered unsigned transactions (raw JSON, like Solana)
 * - --confirm:     sign, send and confirm one by one (src/evm/executor.ts)
 */

import chalk from 'chalk';
import { Decimal } from 'decimal.js';
import { formatUnits, parseUnits, type Address } from 'viem';
import type { PrivateKeyAccount } from 'viem/accounts';
import type { ChainContext } from '../../../core/chain.js';
import { isEvmAddress } from '../../../core/chain.js';
import type { OutputFormat } from '../../../core/types.js';
import type { ExecutionMode } from '../../../core/confirm.js';
import { printDryRunBanner, printConfirmBanner } from '../../../core/confirm.js';
import { ByrealError, ErrorCodes, validationError } from '../../../core/errors.js';
import { getSlippageBps } from '../../../core/solana.js';
import { resolveEvmAccount } from '../../../auth/evm-key.js';
import { exitWithError } from '../../chain.js';
import { outputJson } from '../../output/formatters.js';
import { createTable } from '../../output/formatters.js';
import {
  describeApprovals,
  estimateFirstTx,
  executeEvmTxs,
  toUnsignedTxOutput,
  type EvmTx,
  type EvmExecutionResult,
} from '../../../evm/executor.js';
import { readBalances, NATIVE_TOKEN_ADDRESS, type EvmTokenMeta } from '../../../evm/tokens.js';

/** MNT kept aside for gas in dry-run balance checks (frontend constants) */
export const GAS_RESERVE_MNT = {
  open: '0.01',
  increase: '0.005',
  swap: '0.01',
  default: '0.005',
} as const;

export interface MantleSigner {
  address: Address;
  /** Present when the local Mantle key is loaded (required for --confirm) */
  account?: PrivateKeyAccount;
}

/**
 * --confirm needs the local key; --dry-run / --unsigned-tx can run against
 * --wallet-address (0x) without one.
 */
export function resolveMantleSigner(mode: ExecutionMode, walletAddress: string | undefined, format: OutputFormat): MantleSigner {
  if (mode !== 'confirm' && walletAddress) {
    if (!isEvmAddress(walletAddress)) {
      exitWithError(validationError(`--wallet-address must be a 0x EVM address on Mantle: ${walletAddress}`, 'wallet-address'), format);
    }
    return { address: walletAddress.toLowerCase() as Address };
  }

  const res = resolveEvmAccount();
  if (!res.ok) {
    if (mode === 'unsigned-tx') {
      exitWithError(
        new ByrealError({
          code: ErrorCodes.MISSING_REQUIRED,
          type: 'VALIDATION',
          message: 'Address required for --unsigned-tx. Use --wallet-address <0x…> or configure a Mantle wallet.',
          retryable: false,
        }),
        format,
      );
    }
    exitWithError(res.error, format);
  }
  return { address: res.value.address, account: res.value.account };
}

export function mantleSlippageBps(override: string | undefined, format: OutputFormat): number {
  if (override === undefined) return getSlippageBps();
  const bps = Number(override);
  if (!Number.isInteger(bps) || bps < 0 || bps > 10_000) {
    exitWithError(validationError(`--slippage must be an integer number of basis points (0-10000): ${override}`, 'slippage'), format);
  }
  return bps;
}

/** UI amount (or raw with --raw) → smallest-unit bigint, must be > 0 */
export function toRawAmount(amount: string, decimals: number, isRaw: boolean, field: string, format: OutputFormat): bigint {
  try {
    const raw = isRaw ? BigInt(amount) : parseUnits(amount, decimals);
    if (raw <= 0n) throw new Error('not positive');
    return raw;
  } catch {
    exitWithError(validationError(`${field} must be a positive ${isRaw ? 'integer (raw units)' : 'number'}: ${amount}`, field), format);
  }
}

export function positiveNumber(value: string, field: string, format: OutputFormat): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) exitWithError(validationError(`${field} must be a positive number: ${value}`, field), format);
  return n;
}

/** Parse a decimal tokenId argument */
export function parseTokenId(value: string, field: string, format: OutputFormat): bigint {
  if (!/^\d+$/.test(value.trim())) {
    exitWithError(validationError(`${field} must be a Mantle position tokenId (decimal integer): ${value}`, field), format);
  }
  return BigInt(value.trim());
}

/** Scale a USD value into raw units given a USD price */
export function usdToRaw(usd: number, priceUsd: number, decimals: number): bigint {
  return BigInt(new Decimal(usd).div(priceUsd).mul(new Decimal(10).pow(decimals)).toFixed(0, Decimal.ROUND_DOWN));
}

export function usdValue(raw: bigint, decimals: number, priceUsd: number | undefined): string | undefined {
  if (!priceUsd) return undefined;
  return new Decimal(formatUnits(raw, decimals)).mul(priceUsd).toFixed(2);
}

export interface BalanceRequirement {
  token: string;
  amount: bigint;
}

interface BalanceWarning {
  token: string;
  symbol: string;
  required: string;
  available: string;
  deficit: string;
  suggestion: string;
}

/** Compare wallet balances with the token amounts the plan spends (+ MNT gas reserve) */
export async function checkMantleBalances(
  ctx: ChainContext,
  owner: string,
  requirements: BalanceRequirement[],
  tokenMeta: Map<string, EvmTokenMeta>,
  gasReserveMnt: string,
): Promise<BalanceWarning[]> {
  const needs = new Map<string, bigint>();
  for (const r of requirements) {
    const key = r.token.toLowerCase();
    needs.set(key, (needs.get(key) ?? 0n) + r.amount);
  }
  needs.set(NATIVE_TOKEN_ADDRESS, (needs.get(NATIVE_TOKEN_ADDRESS) ?? 0n) + parseUnits(gasReserveMnt, 18));

  const balances = await readBalances(ctx, owner, [...needs.keys()]);
  const warnings: BalanceWarning[] = [];
  for (const [token, need] of needs) {
    const have = balances.get(token) ?? 0n;
    if (have >= need) continue;
    const meta = token === NATIVE_TOKEN_ADDRESS ? { symbol: ctx.chain.nativeSymbol, decimals: 18 } : tokenMeta.get(token);
    const decimals = meta?.decimals ?? 18;
    const symbol = meta?.symbol ?? token;
    warnings.push({
      token,
      symbol,
      required: formatUnits(need, decimals),
      available: formatUnits(have, decimals),
      deficit: formatUnits(need - have, decimals),
      suggestion:
        token === NATIVE_TOKEN_ADDRESS
          ? `Deposit ${ctx.chain.nativeSymbol} to pay for the amount and gas (includes a ${gasReserveMnt} ${ctx.chain.nativeSymbol} gas reserve)`
          : `Swap to get ${symbol}: byreal-cli --chain mantle swap execute --output-mint ${token} --input-mint <source-token> --amount <amount> --dry-run`,
    });
  }
  return warnings;
}

function previewTxs(txs: EvmTx[]) {
  return txs.map((tx, i) => ({ step: i + 1, label: tx.label, to: tx.to.toLowerCase(), value: tx.value.toString() }));
}

/** --dry-run output shared by all Mantle writes */
export async function emitMantleDryRun(params: {
  ctx: ChainContext;
  format: OutputFormat;
  startTime: number;
  from: Address;
  preview: Record<string, unknown>;
  txs: EvmTx[];
  tokenMeta: Map<string, EvmTokenMeta>;
  requirements: BalanceRequirement[];
  gasReserveMnt: string;
  warnings?: string[];
  title: string;
}): Promise<void> {
  const { ctx, format, startTime, from, preview, txs, tokenMeta, requirements, gasReserveMnt, title } = params;
  printDryRunBanner();

  const lookup = (address: string) => tokenMeta.get(address.toLowerCase());
  const approvals = describeApprovals(txs, lookup);
  const [gasEstimate, balanceWarnings] = await Promise.all([
    estimateFirstTx(ctx, from, txs),
    checkMantleBalances(ctx, from, requirements, tokenMeta, gasReserveMnt),
  ]);

  const data: Record<string, unknown> = {
    mode: 'dry-run',
    chain: ctx.chain.name,
    chainId: ctx.chain.evmChainId,
    from: from.toLowerCase(),
    ...preview,
    approvals,
    transactions: previewTxs(txs),
    gasEstimate,
    gasNote:
      txs.length > 1
        ? 'Only the first transaction is simulated; later ones depend on the approvals before them.'
        : undefined,
  };
  if (params.warnings && params.warnings.length > 0) data.warnings = params.warnings;
  if (balanceWarnings.length > 0) data.balanceWarnings = balanceWarnings;

  if (format === 'json') {
    outputJson(data, startTime);
    return;
  }

  console.log(chalk.cyan.bold(`\n${title} (preview)`) + chalk.gray(`  [mantle · ${ctx.env.name}]\n`));
  const table = createTable(['Field', 'Value']);
  for (const [k, v] of Object.entries(preview)) {
    if (v === undefined) continue;
    table.push([k, typeof v === 'object' ? JSON.stringify(v) : String(v)]);
  }
  console.log(table.toString());

  console.log(chalk.cyan.bold(`\n  Transactions (${txs.length}, sent in order)`));
  previewTxs(txs).forEach((t) => console.log(chalk.white(`    ${t.step}. ${t.label}  → ${t.to}${t.value !== '0' ? `  value ${formatUnits(BigInt(t.value), 18)} MNT` : ''}`)));
  if (gasEstimate && 'gas' in gasEstimate) {
    console.log(chalk.gray(`\n  Gas (tx 1): ${gasEstimate.gas} units ≈ ${gasEstimate.estimatedFee} ${gasEstimate.symbol}`));
  } else if (gasEstimate && 'error' in gasEstimate) {
    console.log(chalk.yellow(`\n  Gas estimate failed: ${gasEstimate.error}`));
  }
  for (const w of params.warnings ?? []) console.log(chalk.yellow(`\n  Warning: ${w}`));
  if (balanceWarnings.length > 0) {
    console.log(chalk.red.bold('\n  Insufficient Balance'));
    for (const w of balanceWarnings) {
      console.log(chalk.red(`    ${w.symbol}: need ${w.required}, have ${w.available} (deficit: ${w.deficit})`));
      console.log(chalk.yellow(`    → ${w.suggestion}`));
    }
  } else {
    console.log(chalk.green('\n  Balance check: sufficient'));
    console.log(chalk.yellow('\n  Use --confirm to execute'));
  }
}

/** --unsigned-tx output (raw JSON on stdout, like the Solana path) */
export function emitMantleUnsigned(ctx: ChainContext, from: string, txs: EvmTx[], extra?: Record<string, unknown>): void {
  console.log(JSON.stringify({ ...toUnsignedTxOutput(ctx, from, txs), ...extra }, null, 2));
}

/** --confirm: execute in order and print the result */
export async function executeMantlePlan(params: {
  ctx: ChainContext;
  format: OutputFormat;
  signer: MantleSigner;
  txs: EvmTx[];
}): Promise<EvmExecutionResult> {
  const { ctx, format, signer, txs } = params;
  if (!signer.account) exitWithError(new Error('Local Mantle key required for --confirm'), format);
  printConfirmBanner();
  try {
    return await executeEvmTxs({ ctx, account: signer.account, txs });
  } catch (e) {
    exitWithError(e, format);
  }
}

export function emitMantleResult(params: {
  ctx: ChainContext;
  format: OutputFormat;
  startTime: number;
  title: string;
  result: EvmExecutionResult;
  extra?: Record<string, unknown>;
}): void {
  const { ctx, format, startTime, title, result, extra } = params;
  const main = result.transactions[result.transactions.length - 1];
  const data = {
    chain: ctx.chain.name,
    chainId: ctx.chain.evmChainId,
    confirmed: true,
    txHash: main?.hash,
    explorer: main?.explorer,
    ...extra,
    transactions: result.transactions,
  };
  if (format === 'json') {
    outputJson(data, startTime);
    return;
  }
  console.log(chalk.green.bold(`\n${title}\n`));
  const table = createTable(['Field', 'Value']);
  for (const [k, v] of Object.entries(extra ?? {})) {
    if (v !== undefined) table.push([k, typeof v === 'object' ? JSON.stringify(v) : String(v)]);
  }
  result.transactions.forEach((t, i) => table.push([`Tx ${i + 1}`, `${t.label}\n${chalk.blue(t.explorer)}`]));
  console.log(table.toString());
}
