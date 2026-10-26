/**
 * Verifies sendAndConfirmTransaction confirms by HTTP polling (no websocket
 * subscription, which kept the process alive on some RPCs): confirmed → ok,
 * on-chain error → TRANSACTION_FAILED, expired blockhash / timeout → error.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Connection, VersionedTransaction } from '@solana/web3.js';

import { sendAndConfirmTransaction } from '../../src/core/transaction.js';

const SIG = 'test-signature';
const signedTx = {
  serialize: () => new Uint8Array([1, 2, 3]),
  message: { recentBlockhash: 'blockhash' },
} as unknown as VersionedTransaction;

type Status = { confirmationStatus?: string; err: unknown } | null;

function mockConnection(statuses: Status[], blockHeight = 100) {
  let i = 0;
  const conn = {
    sendRawTransaction: vi.fn(async () => SIG),
    getLatestBlockhash: vi.fn(async () => ({ blockhash: 'blockhash', lastValidBlockHeight: 150 })),
    getSignatureStatuses: vi.fn(async () => ({
      value: [statuses[Math.min(i++, statuses.length - 1)]],
    })),
    getBlockHeight: vi.fn(async () => blockHeight),
    confirmTransaction: vi.fn(),
  };
  return conn;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('sendAndConfirmTransaction', () => {
  it('returns ok once the signature is confirmed, without a websocket subscription', async () => {
    const conn = mockConnection([{ confirmationStatus: 'confirmed', err: null }]);
    const result = await sendAndConfirmTransaction(conn as unknown as Connection, signedTx);

    expect(result).toEqual({ ok: true, value: { signature: SIG, confirmed: true } });
    expect(conn.confirmTransaction).not.toHaveBeenCalled();
  });

  it('keeps polling while the transaction is pending', async () => {
    vi.useFakeTimers();
    const conn = mockConnection([
      null,
      { confirmationStatus: 'processed', err: null },
      { confirmationStatus: 'finalized', err: null },
    ]);
    const promise = sendAndConfirmTransaction(conn as unknown as Connection, signedTx);
    await vi.advanceTimersByTimeAsync(2000);
    const result = await promise;

    expect(result.ok).toBe(true);
    expect(conn.getSignatureStatuses).toHaveBeenCalledTimes(3);
  });

  it('returns TRANSACTION_FAILED when the confirmed transaction has an error', async () => {
    const conn = mockConnection([{ confirmationStatus: 'confirmed', err: { InstructionError: [0, 'Custom'] } }]);
    const result = await sendAndConfirmTransaction(conn as unknown as Connection, signedTx);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('TRANSACTION_FAILED');
    expect(result.error.details).toEqual({ signature: SIG });
  });

  it('returns an expiry error when the block height passes lastValidBlockHeight', async () => {
    const conn = mockConnection([null], 151);
    const result = await sendAndConfirmTransaction(conn as unknown as Connection, signedTx);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('TRANSACTION_FAILED');
    expect(result.error.message).toContain('block height exceeded');
  });

  it('returns TRANSACTION_TIMEOUT when confirmation exceeds the timeout', async () => {
    const conn = mockConnection([null]);
    const result = await sendAndConfirmTransaction(conn as unknown as Connection, signedTx, {
      confirmationTimeoutMs: 0,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('TRANSACTION_TIMEOUT');
    expect(result.error.details).toEqual({ signature: SIG });
  });
});
