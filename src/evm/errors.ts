/**
 * EVM (Mantle) error helpers
 *
 * Errors from the EVM SDK (Chinese messages prefixed "[evm-clmm-sdk]") and
 * viem are mapped to ByrealError codes. viem errors are matched by name, not
 * instanceof: in dev mode the linked SDK may load its own viem copy.
 */

import { ByrealError, ErrorCodes } from '../core/errors.js';

export interface SentEvmTx {
  label: string;
  hash: string;
  explorer: string;
}

function completedDetails(completed: SentEvmTx[]): Record<string, unknown> {
  return completed.length > 0
    ? { completedTransactions: completed, note: `${completed.length} earlier transaction(s) already landed on-chain` }
    : {};
}

export function evmTxRevertedError(params: {
  step: number;
  total: number;
  tx: SentEvmTx;
  completed: SentEvmTx[];
}): ByrealError {
  const { step, total, tx, completed } = params;
  return new ByrealError({
    code: ErrorCodes.EVM_TX_REVERTED,
    type: 'BUSINESS',
    message: `Transaction ${step}/${total} (${tx.label}) reverted on-chain`,
    details: { failedTransaction: tx, ...completedDetails(completed) },
    suggestions: [{ action: 'view', description: 'Inspect the reverted transaction', command: tx.explorer }],
    retryable: false,
  });
}

export function evmReceiptTimeoutError(params: {
  step: number;
  total: number;
  tx: SentEvmTx;
  completed: SentEvmTx[];
}): ByrealError {
  const { step, total, tx, completed } = params;
  return new ByrealError({
    code: ErrorCodes.EVM_RECEIPT_TIMEOUT,
    type: 'NETWORK',
    message: `Timed out waiting for transaction ${step}/${total} (${tx.label}); it may still be mined. Do not resend before checking the explorer.`,
    details: { pendingTransaction: tx, ...completedDetails(completed) },
    suggestions: [{ action: 'check', description: 'Check the transaction status', command: tx.explorer }],
    retryable: false,
  });
}

export function insufficientGasBalanceError(params: {
  required: string;
  balance: string;
  symbol: string;
  step?: number;
  total?: number;
  completed?: SentEvmTx[];
}): ByrealError {
  const { required, balance, symbol, step, total, completed = [] } = params;
  return new ByrealError({
    code: ErrorCodes.INSUFFICIENT_GAS_BALANCE,
    type: 'BUSINESS',
    message: `Insufficient ${symbol} for gas${step ? ` (transaction ${step}/${total})` : ''}: need ${required} ${symbol}, have ${balance} ${symbol}`,
    details: { required, balance, symbol, ...completedDetails(completed) },
    suggestions: [{ action: 'fund', description: `Deposit ${symbol} to the wallet to pay gas` }],
    retryable: false,
  });
}

interface ErrorLike {
  name?: string;
  message?: string;
  shortMessage?: string;
  details?: string;
  cause?: unknown;
}

function errorChain(e: unknown): ErrorLike[] {
  const chain: ErrorLike[] = [];
  let current: unknown = e;
  for (let i = 0; i < 10 && current && typeof current === 'object'; i++) {
    chain.push(current as ErrorLike);
    current = (current as ErrorLike).cause;
  }
  return chain;
}

const REVERT_ERROR_NAMES = new Set([
  'ContractFunctionRevertedError',
  'ContractFunctionExecutionError',
  'ExecutionRevertedError',
  'EstimateGasExecutionError',
  'CallExecutionError',
]);

const RPC_ERROR_NAMES = new Set([
  'HttpRequestError',
  'TimeoutError',
  'RpcRequestError',
  'WebSocketRequestError',
  'UnknownRpcError',
]);

const RPC_FAILURE_RE = /RPC Request failed|HTTP request failed|rate limit|Too Many Requests|timed? ?out|ECONNRESET|ETIMEDOUT|fetch failed/i;

function truncate(text: string, max = 400): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** Most useful line of a viem RPC failure ("Details: rate limit exceeded…") */
function rpcReason(text: string): string {
  const details = text.match(/Details:\s*(.+)/);
  if (details) return truncate(details[1].trim(), 200);
  const hit = text.match(RPC_FAILURE_RE);
  return hit ? hit[0] : 'request failed';
}

/** "USDC（0x…） 余额不足：本次需要 1.5，钱包只有 0.2。" → English */
function translateInsufficient(sdkMessage: string): string {
  const m = sdkMessage.match(/^(.+?)\s*余额不足：本次需要\s*([\d.]+)，钱包只有\s*([\d.]+)/);
  if (!m) return `Insufficient token balance: ${sdkMessage}`;
  const token = m[1]
    .replace(/原生币（代替 (\S+) 支付，另需留出 gas）/, 'native MNT (paying for $1; keep extra MNT for gas)')
    .replace(/（/g, ' (')
    .replace(/）/g, ')');
  return `Insufficient balance: ${token} needs ${m[2]}, wallet has ${m[3]}`;
}

/** Map an SDK / viem / RPC failure to a ByrealError */
export function toEvmError(e: unknown, completed: SentEvmTx[] = []): ByrealError {
  if (e instanceof ByrealError) return e;

  const chain = errorChain(e);
  const top = chain[0] ?? {};
  const message = top.message || String(e);
  const details: Record<string, unknown> = { ...completedDetails(completed) };
  if (process.env.DEBUG && top.message) details.raw = top.message;

  if (message.startsWith('[evm-clmm-sdk]')) {
    // SDK messages can embed a whole viem error (request body included): keep the first line
    const full = message.replace(/^\[evm-clmm-sdk\]\s*/, '');
    const sdkMessage = truncate(full.split('\n')[0]);
    if (RPC_FAILURE_RE.test(full)) {
      return new ByrealError({
        code: ErrorCodes.RPC_ERROR,
        type: 'NETWORK',
        message: `Mantle RPC error: ${rpcReason(full)}`,
        details: { ...details, sdkMessage },
        suggestions: [{ action: 'retry', description: 'Retry later, or set a dedicated RPC: byreal-cli config set mantle_rpc_url <url>' }],
        retryable: true,
      });
    }
    const insufficient = /余额不足/.test(sdkMessage);
    return new ByrealError({
      code: insufficient ? ErrorCodes.INSUFFICIENT_BALANCE : ErrorCodes.SDK_ERROR,
      type: insufficient ? 'BUSINESS' : 'SYSTEM',
      message: insufficient ? translateInsufficient(sdkMessage) : `EVM SDK error: ${sdkMessage}`,
      details: { ...details, sdkMessage },
      retryable: false,
    });
  }

  const names = new Set(chain.map((c) => c.name).filter(Boolean) as string[]);
  const reason = chain.map((c) => c.shortMessage).find(Boolean) || message.split('\n')[0];

  if (names.has('InsufficientFundsError')) {
    return new ByrealError({
      code: ErrorCodes.INSUFFICIENT_GAS_BALANCE,
      type: 'BUSINESS',
      message: `Insufficient MNT for value + gas: ${reason}`,
      details,
      retryable: false,
    });
  }

  if ([...names].some((n) => REVERT_ERROR_NAMES.has(n))) {
    return new ByrealError({
      code: ErrorCodes.TRANSACTION_FAILED,
      type: 'BUSINESS',
      message: `Transaction would revert: ${reason}`,
      details,
      retryable: false,
    });
  }

  if ([...names].some((n) => RPC_ERROR_NAMES.has(n)) || RPC_FAILURE_RE.test(reason)) {
    return new ByrealError({
      code: ErrorCodes.RPC_ERROR,
      type: 'NETWORK',
      message: `Mantle RPC error: ${rpcReason(message)}`,
      details,
      suggestions: [{ action: 'retry', description: 'Retry later, or set a dedicated RPC: byreal-cli config set mantle_rpc_url <url>' }],
      retryable: true,
    });
  }

  return new ByrealError({
    code: ErrorCodes.UNKNOWN_ERROR,
    type: 'SYSTEM',
    message: truncate(reason || 'Unknown EVM error'),
    details,
    retryable: false,
  });
}
