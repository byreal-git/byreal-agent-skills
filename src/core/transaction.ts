/**
 * Transaction utilities for Byreal CLI
 * Handles deserialization, signing, and sending of Solana transactions
 */

import {
  VersionedTransaction,
  type Connection,
  type Keypair,
} from '@solana/web3.js';
import { ok, err } from './types.js';
import type { Result } from './types.js';
import { ByrealError, transactionError, transactionTimeoutError } from './errors.js';

const CONFIRM_POLL_INTERVAL_MS = 1000;

/**
 * Deserialize a Base64-encoded transaction
 */
export function deserializeTransaction(base64Tx: string): Result<VersionedTransaction, ByrealError> {
  try {
    const buffer = Buffer.from(base64Tx, 'base64');
    const tx = VersionedTransaction.deserialize(buffer);
    return ok(tx);
  } catch (e) {
    return err(transactionError(`Failed to deserialize transaction: ${(e as Error).message}`));
  }
}

/**
 * Sign a versioned transaction with a keypair
 */
export function signTransaction(tx: VersionedTransaction, keypair: Keypair): VersionedTransaction {
  tx.sign([keypair]);
  return tx;
}

/**
 * Serialize a versioned transaction to Base64
 */
export function serializeTransaction(tx: VersionedTransaction): string {
  return Buffer.from(tx.serialize()).toString('base64');
}

/**
 * Send and confirm a signed transaction
 */
export async function sendAndConfirmTransaction(
  connection: Connection,
  signedTx: VersionedTransaction,
  options?: {
    skipPreflight?: boolean;
    maxRetries?: number;
    confirmationTimeoutMs?: number;
  }
): Promise<Result<{ signature: string; confirmed: boolean }, ByrealError>> {
  const timeoutMs = options?.confirmationTimeoutMs ?? 60000;

  try {
    const signature = await connection.sendRawTransaction(signedTx.serialize(), {
      skipPreflight: options?.skipPreflight ?? false,
      maxRetries: options?.maxRetries ?? 3,
    });

    if (process.env.DEBUG) {
      console.error(`[DEBUG] Transaction sent: ${signature}`);
    }

    // Wait for confirmation by polling over HTTP. connection.confirmTransaction()
    // subscribes over a websocket; some RPCs (e.g. Helius) close it with a non-1000
    // code once idle, so rpc-websockets reconnects forever and the process never exits.
    const startTime = Date.now();
    const { lastValidBlockHeight } = await connection.getLatestBlockhash();

    for (;;) {
      const { value: [status] } = await connection.getSignatureStatuses([signature]);

      if (status?.confirmationStatus === 'confirmed' || status?.confirmationStatus === 'finalized') {
        if (status.err) {
          return err(transactionError(
            `Transaction confirmed but failed: ${JSON.stringify(status.err)}`,
            signature
          ));
        }

        const elapsed = Date.now() - startTime;
        if (process.env.DEBUG) {
          console.error(`[DEBUG] Transaction confirmed in ${elapsed}ms`);
        }

        return ok({ signature, confirmed: true });
      }

      if (!status && (await connection.getBlockHeight('confirmed')) > lastValidBlockHeight) {
        return err(transactionError('Transaction expired: block height exceeded', signature));
      }

      if (Date.now() - startTime >= timeoutMs) {
        return err(transactionTimeoutError(signature));
      }

      await new Promise(r => setTimeout(r, CONFIRM_POLL_INTERVAL_MS));
    }
  } catch (e) {
    const message = (e as Error).message || 'Unknown error';
    if (message.includes('timeout') || message.includes('Timeout')) {
      return err(transactionTimeoutError());
    }
    return err(transactionError(message));
  }
}
