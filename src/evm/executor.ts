/**
 * EVM transaction plan executor (Mantle)
 *
 * SDK / router writes produce an ordered list (0..n approves + main tx).
 * --unsigned-tx prints them in order; --confirm signs and sends them one by
 * one, waiting for each receipt, and stops at the first failure while
 * reporting which transactions already landed.
 */

import { decodeFunctionData, erc20Abi, formatUnits, type Address, type Hex, type TransactionReceipt } from 'viem';
import type { PrivateKeyAccount } from 'viem/accounts';
import type { ChainContext } from '../core/chain.js';
import { getPublicClient, getWalletClient } from './client.js';
import {
  toEvmError,
  evmTxRevertedError,
  evmReceiptTimeoutError,
  insufficientGasBalanceError,
  type SentEvmTx,
} from './errors.js';

export interface EvmTx {
  to: Address;
  data: Hex;
  value: bigint;
  label: string;
}

export interface ExecutedEvmTx extends SentEvmTx {
  blockNumber: string;
  gasUsed: string;
}

export interface EvmExecutionResult {
  transactions: ExecutedEvmTx[];
  receipts: TransactionReceipt[];
}

const APPROVE_SELECTOR = '0x095ea7b3';
const RECEIPT_TIMEOUT_MS = 180_000;
/** Load-balanced RPCs can lag a block: wait an extra confirmation after approves */
const APPROVE_CONFIRMATIONS = 2;

export function isApproveTx(tx: { data: Hex }): boolean {
  return tx.data.toLowerCase().startsWith(APPROVE_SELECTOR);
}

/** Replace SDK labels (partly Chinese) with English ones; approves keep "Approving <symbol>" */
export function labelSdkTxs(
  txs: Array<{ to: Address; data: Hex; value: bigint; label: string }>,
  mainLabel: string,
): EvmTx[] {
  return txs.map((tx, i) => ({
    to: tx.to,
    data: tx.data,
    value: tx.value,
    label: i === txs.length - 1 && !isApproveTx(tx) ? mainLabel : tx.label,
  }));
}

/** Decode approve(spender, amount) txs for previews */
export function describeApprovals(
  txs: EvmTx[],
  tokenMeta: (address: string) => { symbol?: string; decimals?: number } | undefined,
): Array<{ token: string; symbol?: string; spender: string; amount: string; amountRaw: string }> {
  const approvals = [];
  for (const tx of txs) {
    if (!isApproveTx(tx)) continue;
    const { args } = decodeFunctionData({ abi: erc20Abi, data: tx.data });
    const [spender, amount] = args as readonly [Address, bigint];
    const meta = tokenMeta(tx.to.toLowerCase());
    approvals.push({
      token: tx.to.toLowerCase(),
      symbol: meta?.symbol,
      spender: spender.toLowerCase(),
      amount: meta?.decimals !== undefined ? formatUnits(amount, meta.decimals) : amount.toString(),
      amountRaw: amount.toString(),
    });
  }
  return approvals;
}

/** --unsigned-tx payload: ordered, value as decimal string, no nonce / gas */
export function toUnsignedTxOutput(ctx: ChainContext, from: string, txs: EvmTx[]) {
  return {
    chain: ctx.chain.name,
    chainId: ctx.chain.evmChainId,
    from: from.toLowerCase(),
    unsignedTransactions: txs.map((tx) => ({
      label: tx.label,
      to: tx.to.toLowerCase(),
      data: tx.data,
      value: tx.value.toString(),
      chainId: ctx.chain.evmChainId,
    })),
    note:
      txs.length > 1
        ? 'Send these transactions in order; wait for each to be confirmed before sending the next.'
        : 'Sign and send this transaction; nonce and gas are left to the signer.',
  };
}

/**
 * Dry-run gas estimate. Only the first transaction can be simulated: later
 * ones usually depend on the approvals before them.
 */
export async function estimateFirstTx(
  ctx: ChainContext,
  from: Address,
  txs: EvmTx[],
): Promise<{ label: string; gas: string; maxFeePerGasGwei: string; estimatedFee: string; symbol: string } | { error: string } | undefined> {
  const first = txs[0];
  if (!first) return undefined;
  const publicClient = getPublicClient(ctx);
  try {
    const [gas, fees] = await Promise.all([
      publicClient.estimateGas({ account: from, to: first.to, data: first.data, value: first.value }),
      publicClient.estimateFeesPerGas(),
    ]);
    const buffered = (gas * 12n) / 10n;
    return {
      label: first.label,
      gas: buffered.toString(),
      maxFeePerGasGwei: formatUnits(fees.maxFeePerGas, 9),
      estimatedFee: formatUnits(buffered * fees.maxFeePerGas, 18),
      symbol: ctx.chain.nativeSymbol,
    };
  } catch (e) {
    return { error: toEvmError(e).message };
  }
}

function isReceiptTimeout(e: unknown): boolean {
  const name = (e as { name?: string })?.name;
  return name === 'WaitForTransactionReceiptTimeoutError' || name === 'TimeoutError';
}

/** Sign, send and confirm the transactions one by one */
export async function executeEvmTxs(params: {
  ctx: ChainContext;
  account: PrivateKeyAccount;
  txs: EvmTx[];
  log?: (message: string) => void;
  /** Progress numbering when one flow runs in several batches (e.g. swap: approve, re-quote, swap) */
  progress?: { offset: number; total: number };
}): Promise<EvmExecutionResult> {
  const { ctx, account, txs, log = (m) => console.error(m) } = params;
  const offset = params.progress?.offset ?? 0;
  const shownTotal = params.progress?.total ?? txs.length;
  const publicClient = getPublicClient(ctx);
  const walletClient = getWalletClient(ctx, account);
  const symbol = ctx.chain.nativeSymbol;
  const total = txs.length;
  const completed: ExecutedEvmTx[] = [];
  const receipts: TransactionReceipt[] = [];

  for (let i = 0; i < total; i++) {
    const tx = txs[i];
    const step = i + 1;

    // Estimate without fee fields (some RPCs misreport low balance as a revert), +20% buffer
    let gas: bigint;
    let maxFeePerGas: bigint;
    let maxPriorityFeePerGas: bigint;
    try {
      const estimated = await publicClient.estimateGas({ account: account.address, to: tx.to, data: tx.data, value: tx.value });
      gas = (estimated * 12n) / 10n;
      const fees = await publicClient.estimateFeesPerGas();
      maxFeePerGas = fees.maxFeePerGas;
      maxPriorityFeePerGas = fees.maxPriorityFeePerGas;
    } catch (e) {
      throw toEvmError(e, completed);
    }

    let balance: bigint;
    try {
      balance = await publicClient.getBalance({ address: account.address, blockTag: 'pending' });
    } catch (e) {
      throw toEvmError(e, completed);
    }
    const required = tx.value + gas * maxFeePerGas;
    if (balance < required) {
      throw insufficientGasBalanceError({
        required: formatUnits(required, 18),
        balance: formatUnits(balance, 18),
        symbol,
        step,
        total,
        completed,
      });
    }

    let hash: Hex;
    try {
      hash = await walletClient.sendTransaction({
        account,
        chain: walletClient.chain,
        to: tx.to,
        data: tx.data,
        value: tx.value,
        gas,
        maxFeePerGas,
        maxPriorityFeePerGas,
        type: 'eip1559',
      });
    } catch (e) {
      throw toEvmError(e, completed);
    }

    const sent: SentEvmTx = { label: tx.label, hash, explorer: ctx.chain.explorerTxUrl(hash) };
    log(`  [${offset + step}/${shownTotal}] ${tx.label}: ${hash}`);

    let receipt: TransactionReceipt;
    try {
      receipt = await publicClient.waitForTransactionReceipt({
        hash,
        timeout: RECEIPT_TIMEOUT_MS,
        confirmations: isApproveTx(tx) && step < total ? APPROVE_CONFIRMATIONS : 1,
      });
    } catch (e) {
      if (isReceiptTimeout(e)) throw evmReceiptTimeoutError({ step, total, tx: sent, completed });
      throw toEvmError(e, [...completed, { ...sent, blockNumber: '', gasUsed: '' }]);
    }

    if (receipt.status !== 'success') {
      throw evmTxRevertedError({ step, total, tx: sent, completed });
    }

    completed.push({ ...sent, blockNumber: receipt.blockNumber.toString(), gasUsed: receipt.gasUsed.toString() });
    receipts.push(receipt);
  }

  return { transactions: completed, receipts };
}
