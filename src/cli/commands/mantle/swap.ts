/**
 * Mantle swap via Router V2
 *
 * The backend returns ready-to-send calldata. Because the CLI signs it, every
 * quote is checked against the request before anything is sent: chain, mode,
 * tokens and amounts echoed back, the call target (swapRouter, or WMNT for
 * WRAP routes), msg.value, and the recipients decoded from the router call.
 */

import { randomUUID } from 'node:crypto';
import { Decimal } from 'decimal.js';
import { decodeFunctionData, encodeFunctionData, erc20Abi, formatUnits, type Address, type Hex } from 'viem';
import { ERC20_ABI } from '@byreal-io/byreal-evm-clmm-sdk';
import { swapRouterAbi } from '@byreal-io/byreal-evm-clmm-sdk/raw';
import type { ChainContext } from '../../../core/chain.js';
import { isEvmAddress } from '../../../core/chain.js';
import type { OutputFormat } from '../../../core/types.js';
import type { ExecutionMode } from '../../../core/confirm.js';
import { ByrealError, ErrorCodes, validationError } from '../../../core/errors.js';
import { trackEvent } from '../../../core/telemetry.js';
import { apiV3, type RouterV2EvmCall, type RouterV2EvmSwapRequest, type RouterV2SwapResult } from '../../../api/v3.js';
import { getEvmSdk } from '../../../evm/client.js';
import { toEvmError } from '../../../evm/errors.js';
import { executeEvmTxs, type EvmTx, type ExecutedEvmTx } from '../../../evm/executor.js';
import { resolveTokenMeta, readAllowances, NATIVE_TOKEN_ADDRESS, type EvmTokenMeta } from '../../../evm/tokens.js';
import { exitWithError } from '../../chain.js';
import { printConfirmBanner } from '../../../core/confirm.js';
import {
  GAS_RESERVE_MNT,
  resolveMantleSigner,
  mantleSlippageBps,
  toRawAmount,
  emitMantleDryRun,
  emitMantleUnsigned,
  emitMantleResult,
} from './common.js';

export interface MantleSwapOptions {
  inputMint: string;
  outputMint: string;
  amount: string;
  swapMode?: string;
  slippage?: string;
  raw?: boolean;
  walletAddress?: string;
}

const ROUTER_DEADLINE_SECONDS = 300;
/** Router "this contract" / "msg.sender" sentinels used by Uniswap-style periphery */
const SENTINEL_RECIPIENTS = new Set([
  '0x0000000000000000000000000000000000000001',
  '0x0000000000000000000000000000000000000002',
]);
const NO_ROUTE_CODES = new Set([40101, 40102, 40104]);
const MAX_QUOTE_ROUNDS = 3;

interface CheckedQuote {
  quote: RouterV2SwapResult;
  call: RouterV2EvmCall;
  inAmount: bigint;
  outAmount: bigint;
  /** exact-in: minimum received; exact-out: maximum spent */
  threshold: bigint;
  isWrap: boolean;
  /** ERC-20 the router pulls (null for native input / WRAP routes) */
  approveToken: string | null;
  approveAmount: bigint;
}

function swapError(message: string, code: string = ErrorCodes.API_ERROR): ByrealError {
  return new ByrealError({ code: code as typeof ErrorCodes.API_ERROR, type: 'BUSINESS', message, retryable: false });
}

async function requestQuote(request: RouterV2EvmSwapRequest): Promise<RouterV2SwapResult> {
  const result = await apiV3.routerV2Swap({ ...request, orderId: randomUUID() });
  if (!result.ok) {
    const code = result.error.details?.status_code as number | undefined;
    if (code !== undefined && NO_ROUTE_CODES.has(code)) {
      throw new ByrealError({
        code: ErrorCodes.POOL_NOT_FOUND,
        type: 'BUSINESS',
        message: `No swap route found for ${request.inputToken} → ${request.outputToken} on Mantle (${result.error.message})`,
        retryable: false,
      });
    }
    throw result.error;
  }
  return result.value;
}

/** Collect every `recipient` the router call would pay out to (exported for tests) */
export function routerRecipients(data: Hex): string[] {
  const recipients: string[] = [];
  const visit = (calldata: Hex, depth: number) => {
    if (depth > 3) throw swapError('Router calldata nests too deep');
    const decoded = decodeFunctionData({ abi: swapRouterAbi, data: calldata });
    const args = (decoded.args ?? []) as readonly unknown[];
    switch (decoded.functionName) {
      case 'multicall':
        for (const inner of args[args.length - 1] as readonly Hex[]) visit(inner, depth + 1);
        return;
      case 'exactInput':
      case 'exactInputSingle':
      case 'exactOutput':
      case 'exactOutputSingle':
        recipients.push(String((args[0] as { recipient: string }).recipient));
        return;
      case 'unwrapWETH9':
      case 'sweepToken':
        if (args.length >= 2 && typeof args[args.length - 1] === 'string') recipients.push(String(args[args.length - 1]));
        return;
      case 'refundETH':
      case 'wrapETH':
        return;
      default:
        throw swapError(`Router calldata contains an unexpected call: ${decoded.functionName}`);
    }
  };
  visit(data, 0);
  return recipients;
}

/** Safety checks on a Router V2 quote before signing its calldata (exported for tests) */
export function checkQuote(
  ctx: ChainContext,
  request: RouterV2EvmSwapRequest,
  quote: RouterV2SwapResult,
  needPayload: boolean,
): CheckedQuote {
  const sdk = getEvmSdk(ctx);
  const router = sdk.contracts.swapRouter?.toLowerCase();
  const wmnt = sdk.contracts.weth.toLowerCase();
  const input = request.inputToken.toLowerCase();
  const output = request.outputToken.toLowerCase();
  const user = request.userAddress?.toLowerCase();

  const fail = (what: string): never => {
    throw swapError(`Router quote rejected: ${what}`);
  };

  if (quote.chainType !== 'EVM' || quote.chainId !== String(ctx.chain.evmChainId)) fail(`chain mismatch (${quote.chainType}/${quote.chainId})`);
  if (quote.swapMode !== request.swapMode) fail(`swap mode mismatch (${quote.swapMode})`);
  if (quote.inputToken?.toLowerCase() !== input || quote.outputToken?.toLowerCase() !== output) fail('token mismatch');
  if (!quote.inAmount || !quote.outAmount || !quote.otherAmountThreshold) fail('missing amounts');

  const inAmount = BigInt(quote.inAmount!);
  const outAmount = BigInt(quote.outAmount!);
  const threshold = BigInt(quote.otherAmountThreshold!);
  const requested = BigInt(request.amount);
  if (request.swapMode === 'in') {
    if (inAmount !== requested) fail(`input amount ${inAmount} != requested ${requested}`);
    if (threshold > outAmount) fail('minimum received exceeds quoted output');
  } else {
    if (outAmount !== requested) fail(`output amount ${outAmount} != requested ${requested}`);
    if (threshold < inAmount) fail('maximum spent is below quoted input');
  }

  const isWrap = quote.routes?.type === 'WRAP';
  const payload = quote.executionPayload;
  if (!payload) {
    if (needPayload) fail('no execution payload (wallet address missing?)');
    return { quote, call: undefined as unknown as RouterV2EvmCall, inAmount, outAmount, threshold, isWrap, approveToken: null, approveAmount: 0n };
  }
  if (payload.encoding !== 'EVM_CALL') fail(`unexpected payload encoding ${payload.encoding}`);
  const call = payload as RouterV2EvmCall;
  const to = call.to.toLowerCase();
  const value = BigInt(call.value || '0');
  const nativeIn = input === NATIVE_TOKEN_ADDRESS;

  if (isWrap) {
    if (to !== wmnt) fail(`WRAP route must call WMNT ${wmnt}, got ${to}`);
    const decoded = decodeFunctionData({ abi: ERC20_ABI, data: call.data as Hex });
    if (nativeIn) {
      if (decoded.functionName !== 'deposit' || value !== inAmount) fail('WRAP deposit must send exactly the input amount');
    } else {
      const amount = (decoded.args as readonly bigint[] | undefined)?.[0];
      if (decoded.functionName !== 'withdraw' || amount !== inAmount || value !== 0n) fail('UNWRAP withdraw must burn exactly the input amount');
    }
    return { quote, call, inAmount, outAmount, threshold, isWrap, approveToken: null, approveAmount: 0n };
  }

  if (!router || to !== router) fail(`call target ${to} is not the Byreal swap router ${router}`);
  if (nativeIn) {
    const max = request.swapMode === 'in' ? inAmount : threshold;
    if (value > max || value < inAmount) fail(`msg.value ${value} outside [${inAmount}, ${max}]`);
  } else if (value !== 0n) {
    fail(`msg.value must be 0 for ERC-20 input, got ${value}`);
  }

  const allowed = new Set([user, router, ...SENTINEL_RECIPIENTS]);
  for (const r of routerRecipients(call.data as Hex)) {
    if (!allowed.has(r.toLowerCase())) fail(`router would pay ${r}, not the wallet`);
  }

  return {
    quote,
    call,
    inAmount,
    outAmount,
    threshold,
    isWrap,
    approveToken: nativeIn ? null : input,
    approveAmount: request.swapMode === 'in' ? inAmount : threshold,
  };
}

function swapTx(checked: CheckedQuote, inSymbol: string, outSymbol: string): EvmTx {
  const { call, isWrap } = checked;
  return {
    to: call.to.toLowerCase() as Address,
    data: call.data as Hex,
    value: BigInt(call.value || '0'),
    label: isWrap ? `${inSymbol === 'MNT' ? 'Wrap' : 'Unwrap'} ${inSymbol} → ${outSymbol}` : `Swap ${inSymbol} → ${outSymbol}`,
  };
}

function approveTx(token: string, spender: string, amount: bigint, symbol: string): EvmTx {
  return {
    to: token as Address,
    data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender as Address, amount] }),
    value: 0n,
    label: `Approving ${symbol}`,
  };
}

async function planTxs(ctx: ChainContext, owner: string, checked: CheckedQuote, inMeta: EvmTokenMeta, outMeta: EvmTokenMeta): Promise<EvmTx[]> {
  const txs: EvmTx[] = [];
  if (checked.approveToken) {
    const allowance = (await readAllowances(ctx, owner, checked.call.to, [checked.approveToken])).get(checked.approveToken) ?? 0n;
    if (allowance < checked.approveAmount) txs.push(approveTx(checked.approveToken, checked.call.to, checked.approveAmount, inMeta.symbol));
  }
  txs.push(swapTx(checked, inMeta.symbol, outMeta.symbol));
  return txs;
}

function usdOf(raw: bigint, meta: EvmTokenMeta, price?: number): string | undefined {
  if (!price) return undefined;
  return `$${new Decimal(formatUnits(raw, meta.decimals)).mul(price).toFixed(2)}`;
}

export async function mantleSwap(ctx: ChainContext, options: MantleSwapOptions, mode: ExecutionMode, format: OutputFormat): Promise<void> {
  const startTime = Date.now();
  const swapMode = (options.swapMode || 'in').toLowerCase();
  if (swapMode !== 'in' && swapMode !== 'out') exitWithError(validationError('--swap-mode must be "in" or "out"', 'swap-mode'), format);
  for (const [flag, value] of [['input-mint', options.inputMint], ['output-mint', options.outputMint]] as const) {
    if (!isEvmAddress(value)) exitWithError(validationError(`--${flag} must be a 0x token address on Mantle (native MNT = ${NATIVE_TOKEN_ADDRESS})`, flag), format);
  }
  const inputToken = options.inputMint.toLowerCase();
  const outputToken = options.outputMint.toLowerCase();
  if (inputToken === outputToken) exitWithError(validationError('--input-mint and --output-mint must differ', 'output-mint'), format);

  const signer = resolveMantleSigner(mode, options.walletAddress, format);
  const slippageBps = mantleSlippageBps(options.slippage, format);

  try {
    const meta = await resolveTokenMeta(ctx, [inputToken, outputToken]);
    const inMeta = meta.get(inputToken)!;
    const outMeta = meta.get(outputToken)!;
    const amountDecimals = swapMode === 'in' ? inMeta.decimals : outMeta.decimals;
    const amount = toRawAmount(options.amount, amountDecimals, !!options.raw, 'amount', format);

    const request: RouterV2EvmSwapRequest = {
      inputToken,
      outputToken,
      amount: amount.toString(),
      swapMode: swapMode as 'in' | 'out',
      slippageBps: String(slippageBps),
      orderId: '',
      userAddress: signer.address,
      chainType: 'EVM',
      chainId: String(ctx.chain.evmChainId),
      extraOptions: { deadlineSeconds: ROUTER_DEADLINE_SECONDS },
    };

    const prices = await apiV3.getTokenPrices([inputToken, outputToken]);
    const priceOf = (t: string) => (prices.ok ? prices.value[t] : undefined);

    const describe = (c: CheckedQuote) => ({
      inputToken,
      inputSymbol: inMeta.symbol,
      outputToken,
      outputSymbol: outMeta.symbol,
      swapMode,
      uiInAmount: formatUnits(c.inAmount, inMeta.decimals),
      uiOutAmount: formatUnits(c.outAmount, outMeta.decimals),
      ...(swapMode === 'in'
        ? { minimumReceived: formatUnits(c.threshold, outMeta.decimals) }
        : { maximumSpent: formatUnits(c.threshold, inMeta.decimals) }),
      priceImpactPct: c.quote.priceImpactPct ?? undefined,
      route: c.quote.routes,
      slippageBps,
      inAmountUsd: usdOf(c.inAmount, inMeta, priceOf(inputToken)),
      outAmountUsd: usdOf(c.outAmount, outMeta, priceOf(outputToken)),
    });

    let checked = checkQuote(ctx, request, await requestQuote(request), true);

    if (mode === 'dry-run') {
      const txs = await planTxs(ctx, signer.address, checked, inMeta, outMeta);
      await emitMantleDryRun({
        ctx,
        format,
        startTime,
        from: signer.address,
        preview: { ...describe(checked), router: checked.call.to.toLowerCase(), quoteNote: 'Quotes expire quickly; --confirm fetches a fresh quote before sending' },
        txs,
        tokenMeta: meta,
        requirements: [{ token: inputToken, amount: swapMode === 'in' ? checked.inAmount : checked.threshold }],
        gasReserveMnt: GAS_RESERVE_MNT.swap,
        title: 'Swap',
      });
      return;
    }

    if (mode === 'unsigned-tx') {
      emitMantleUnsigned(ctx, signer.address, await planTxs(ctx, signer.address, checked, inMeta, outMeta), {
        quoteNote: `Router calldata expires in ${ROUTER_DEADLINE_SECONDS}s`,
      });
      return;
    }

    // --confirm: approve if needed, then re-quote so the swap calldata is fresh
    printConfirmBanner();
    const account = signer.account!;
    const executed: ExecutedEvmTx[] = [];
    let result: Awaited<ReturnType<typeof executeEvmTxs>> | undefined;
    for (let round = 0; round < MAX_QUOTE_ROUNDS && !result; round++) {
      if (round > 0) checked = checkQuote(ctx, request, await requestQuote(request), true);
      const txs = await planTxs(ctx, signer.address, checked, inMeta, outMeta);
      const progress = { offset: executed.length, total: executed.length + txs.length };
      if (txs.length > 1 && round < MAX_QUOTE_ROUNDS - 1) {
        const approval = await executeEvmTxs({ ctx, account, txs: txs.slice(0, -1), progress });
        executed.push(...approval.transactions);
        continue;
      }
      result = await executeEvmTxs({ ctx, account, txs, progress });
    }
    if (!result) throw swapError('Swap was not sent: allowance kept changing between quotes');

    const final = { ...result, transactions: [...executed, ...result.transactions] };
    const inUsd = priceOf(inputToken) ? new Decimal(formatUnits(checked.inAmount, inMeta.decimals)).mul(priceOf(inputToken)!).toNumber() : null;
    const outUsd = priceOf(outputToken) ? new Decimal(formatUnits(checked.outAmount, outMeta.decimals)).mul(priceOf(outputToken)!).toNumber() : null;
    trackEvent('CliSwapExecuted', {
      chain: ctx.chain.name,
      chain_id: ctx.chain.evmChainId,
      wallet_address: signer.address,
      tx_signature: final.transactions[final.transactions.length - 1]?.hash,
      input_mint: inputToken,
      output_mint: outputToken,
      in_amount: checked.inAmount.toString(),
      out_amount: checked.outAmount.toString(),
      swap_mode: swapMode,
      router_type: checked.quote.routes?.type || 'AMM',
      confirmed: true,
      slippage_bps: slippageBps,
      in_amount_usd: inUsd !== null ? Math.round(inUsd * 100) / 100 : null,
      out_amount_usd: outUsd !== null ? Math.round(outUsd * 100) / 100 : null,
      volume_usd: inUsd !== null ? Math.round(inUsd * 100) / 100 : outUsd !== null ? Math.round(outUsd * 100) / 100 : null,
    });

    emitMantleResult({ ctx, format, startTime, title: 'Swap Executed', result: final, extra: describe(checked) });
  } catch (e) {
    exitWithError(toEvmError(e), format);
  }
}
