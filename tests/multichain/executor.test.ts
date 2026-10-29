/**
 * EVM executor: sends in order and waits for each receipt (2 confirmations
 * after approves), checks MNT for value + gas first, and on failure stops
 * while reporting the transactions that already landed.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { encodeFunctionData, erc20Abi, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const publicClient = {
  estimateGas: vi.fn(),
  estimateFeesPerGas: vi.fn(),
  getBalance: vi.fn(),
  waitForTransactionReceipt: vi.fn(),
};
const walletClient = { chain: { id: 5000 }, sendTransaction: vi.fn() };
vi.mock('../../src/evm/client.js', () => ({
  getPublicClient: () => publicClient,
  getWalletClient: () => walletClient,
}));

import { executeEvmTxs, toUnsignedTxOutput, labelSdkTxs, describeApprovals, type EvmTx } from '../../src/evm/executor.js';
import { CHAINS } from '../../src/core/chain.js';
import { ENV_PROFILES } from '../../src/core/env.js';
import { ByrealError } from '../../src/core/errors.js';

const ctx = { chain: CHAINS.mantle, env: ENV_PROFILES.perf };
// Hardhat's well-known test key: never holds funds
const account = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const TOKEN = '0x09bc4e0d864854c6afb6eb9a9cdf58ac190d0df9';
const NPM = '0x77704b29be267ad9a7843fa5f799881ada21b9fa';

const approve: EvmTx = {
  to: TOKEN,
  data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [NPM, 1_000_000n] }),
  value: 0n,
  label: 'Approving USDC',
};
const mint: EvmTx = { to: NPM, data: '0x12345678' as Hex, value: 0n, label: 'Open position (mint)' };

beforeEach(() => {
  vi.clearAllMocks();
  publicClient.estimateGas.mockResolvedValue(100_000n);
  publicClient.estimateFeesPerGas.mockResolvedValue({ maxFeePerGas: 1_000n, maxPriorityFeePerGas: 1n });
  publicClient.getBalance.mockResolvedValue(10n ** 18n);
  let n = 0;
  walletClient.sendTransaction.mockImplementation(async () => `0x${(++n).toString(16).padStart(64, '0')}`);
  publicClient.waitForTransactionReceipt.mockImplementation(async ({ hash }: { hash: string }) => ({
    status: 'success',
    transactionHash: hash,
    blockNumber: 1n,
    gasUsed: 50_000n,
    logs: [],
  }));
});

describe('executeEvmTxs', () => {
  it('sends in order with +20% gas, EIP-1559 fields and 2 confirmations after approves', async () => {
    const res = await executeEvmTxs({ ctx, account, txs: [approve, mint], log: () => undefined });
    expect(res.transactions.map((t) => t.label)).toEqual(['Approving USDC', 'Open position (mint)']);
    const sent = walletClient.sendTransaction.mock.calls.map((c) => c[0]);
    expect(sent[0]).toMatchObject({ to: TOKEN, gas: 120_000n, maxFeePerGas: 1_000n, type: 'eip1559' });
    expect(sent[1]).toMatchObject({ to: NPM });
    const waits = publicClient.waitForTransactionReceipt.mock.calls.map((c) => c[0].confirmations);
    expect(waits).toEqual([2, 1]);
    expect(res.transactions[0].explorer).toMatch(/^https:\/\/mantlescan\.xyz\/tx\/0x/);
  });

  it('stops at a reverted transaction and lists the ones that landed', async () => {
    publicClient.waitForTransactionReceipt
      .mockImplementationOnce(async ({ hash }: { hash: string }) => ({ status: 'success', transactionHash: hash, blockNumber: 1n, gasUsed: 1n, logs: [] }))
      .mockImplementationOnce(async ({ hash }: { hash: string }) => ({ status: 'reverted', transactionHash: hash, blockNumber: 2n, gasUsed: 1n, logs: [] }));
    const err = await executeEvmTxs({ ctx, account, txs: [approve, mint], log: () => undefined }).catch((e) => e);
    expect(err).toBeInstanceOf(ByrealError);
    expect(err.code).toBe('EVM_TX_REVERTED');
    expect(err.message).toContain('2/2');
    expect((err.details.completedTransactions as unknown[]).length).toBe(1);
  });

  it('refuses to send when MNT cannot cover value + gas', async () => {
    publicClient.getBalance.mockResolvedValue(1n);
    const err = await executeEvmTxs({ ctx, account, txs: [mint], log: () => undefined }).catch((e) => e);
    expect(err.code).toBe('INSUFFICIENT_GAS_BALANCE');
    expect(walletClient.sendTransaction).not.toHaveBeenCalled();
  });

  it('reports a receipt timeout without resending', async () => {
    publicClient.waitForTransactionReceipt.mockRejectedValue(Object.assign(new Error('timed out'), { name: 'WaitForTransactionReceiptTimeoutError' }));
    const err = await executeEvmTxs({ ctx, account, txs: [mint], log: () => undefined }).catch((e) => e);
    expect(err.code).toBe('EVM_RECEIPT_TIMEOUT');
    expect(walletClient.sendTransaction).toHaveBeenCalledTimes(1);
  });

  it('maps a failing gas estimate (would revert) before sending anything', async () => {
    publicClient.estimateGas.mockRejectedValue(
      Object.assign(new Error('Execution reverted'), { name: 'EstimateGasExecutionError', shortMessage: 'Execution reverted with reason: Not approved.' }),
    );
    const err = await executeEvmTxs({ ctx, account, txs: [mint], log: () => undefined }).catch((e) => e);
    expect(err.code).toBe('TRANSACTION_FAILED');
    expect(err.message).toContain('Not approved');
    expect(walletClient.sendTransaction).not.toHaveBeenCalled();
  });
});

describe('plan helpers', () => {
  it('prints unsigned transactions in order with decimal values', () => {
    const out = toUnsignedTxOutput(ctx, '0xF39FD6E51AAD88F6F4CE6AB8827279CFFFB92266', [approve, { ...mint, value: 5n }]);
    expect(out).toMatchObject({ chain: 'mantle', chainId: 5000, from: '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266' });
    expect(out.unsignedTransactions.map((t) => [t.label, t.value])).toEqual([
      ['Approving USDC', '0'],
      ['Open position (mint)', '5'],
    ]);
    expect(out.note).toContain('in order');
  });

  it('relabels only the main transaction and decodes approvals', () => {
    const txs = labelSdkTxs([{ ...approve, label: 'Approving USDC' }, { ...mint, label: '开仓' }], 'Open position (mint)');
    expect(txs.map((t) => t.label)).toEqual(['Approving USDC', 'Open position (mint)']);
    const approvals = describeApprovals(txs, () => ({ symbol: 'USDC', decimals: 6 }));
    expect(approvals).toEqual([{ token: TOKEN, symbol: 'USDC', spender: NPM, amount: '1', amountRaw: '1000000' }]);
  });
});
