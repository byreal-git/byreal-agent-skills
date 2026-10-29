/**
 * Checks that guard what the CLI signs on Mantle: Router V2 quotes (target,
 * value, echoed amounts, decoded recipients), reward vouchers (EIP-712
 * domain, beneficiary) and the error mapping for SDK / RPC failures.
 */
import { describe, it, expect, afterEach, beforeAll } from 'vitest';
import { encodeFunctionData, type Hex } from 'viem';
import { swapRouterAbi } from '@byreal-io/byreal-evm-clmm-sdk/raw';

import { checkQuote, routerRecipients } from '../../src/cli/commands/mantle/swap.js';
import { parseRewardVoucher, latestVouchers, decodeVoucherPayload } from '../../src/cli/commands/mantle/rewards.js';
import { toEvmError } from '../../src/evm/errors.js';
import { getEvmSdk } from '../../src/evm/client.js';
import { CHAINS } from '../../src/core/chain.js';
import { ENV_PROFILES } from '../../src/core/env.js';
import type { RouterV2EvmSwapRequest, RouterV2SwapResult, EvmRewardClaimInfo } from '../../src/api/v3.js';

const ctx = { chain: CHAINS.mantle, env: ENV_PROFILES.perf };
const USER = '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266';
const ATTACKER = '0x000000000000000000000000000000000000dead';
const USDC = '0x09bc4e0d864854c6afb6eb9a9cdf58ac190d0df9';
const TV2C = '0x1be06b70aaf71f7136a5ee02bb3bf27355f92373';
const NATIVE = '0x0000000000000000000000000000000000000000';
let ROUTER: string;
let WMNT: string;
let VAULT: string;

beforeAll(() => {
  const sdk = getEvmSdk(ctx);
  ROUTER = sdk.contracts.swapRouter!.toLowerCase();
  WMNT = sdk.contracts.weth.toLowerCase();
  VAULT = sdk.contracts.rewardClaimVault!.toLowerCase();
});

function routerCall(recipient: string): Hex {
  const inner = encodeFunctionData({
    abi: swapRouterAbi,
    functionName: 'exactInputSingle',
    args: [{ tokenIn: USDC, tokenOut: TV2C, tickSpacing: 1, recipient, amountIn: 500000n, amountOutMinimum: 1n, sqrtPriceLimitX96: 0n, extraFeeClass: 1 }],
  });
  return encodeFunctionData({ abi: swapRouterAbi, functionName: 'multicall', args: [1893456000n, [inner]] });
}

function request(overrides: Partial<RouterV2EvmSwapRequest> = {}): RouterV2EvmSwapRequest {
  return {
    inputToken: USDC,
    outputToken: TV2C,
    amount: '500000',
    swapMode: 'in',
    slippageBps: '100',
    orderId: 'x',
    userAddress: USER,
    chainType: 'EVM',
    chainId: '5000',
    extraOptions: { deadlineSeconds: 300 },
    ...overrides,
  };
}

function quote(overrides: Partial<RouterV2SwapResult> = {}, payload: Partial<{ to: string; data: string; value: string }> = {}): RouterV2SwapResult {
  return {
    result: { retCode: 0, retMsg: 'ok' },
    chainType: 'EVM',
    chainId: '5000',
    inputToken: USDC,
    outputToken: TV2C,
    inAmount: '500000',
    outAmount: '505697955719183503746',
    otherAmountThreshold: '500640976161991668708',
    swapMode: 'in',
    routes: { type: 'AMM', pools: ['0xfbef6196a76a470e2712c1098393310ecf8fa2e7'] },
    executionPayload: { encoding: 'EVM_CALL', to: ROUTER, data: routerCall(USER), value: '0', gasLimit: null, ...payload },
    ...overrides,
  };
}

describe('Router V2 quote checks', () => {
  it('accepts a well-formed quote and requires approving the input to the router', () => {
    const checked = checkQuote(ctx, request(), quote(), true);
    expect(checked.approveToken).toBe(USDC);
    expect(checked.approveAmount).toBe(500000n);
  });

  it('rejects a call to anything but the swap router', () => {
    expect(() => checkQuote(ctx, request(), quote({}, { to: ATTACKER }), true)).toThrow(/not the Byreal swap router/);
  });

  it('rejects msg.value on ERC-20 input and mismatched amounts or tokens', () => {
    expect(() => checkQuote(ctx, request(), quote({}, { value: '1' }), true)).toThrow(/msg.value must be 0/);
    expect(() => checkQuote(ctx, request({ amount: '400000' }), quote(), true)).toThrow(/input amount/);
    expect(() => checkQuote(ctx, request(), quote({ outputToken: ATTACKER }), true)).toThrow(/token mismatch/);
  });

  it('rejects calldata that pays someone else', () => {
    expect(routerRecipients(routerCall(USER))).toEqual([expect.stringMatching(/0xf39f/i)]);
    expect(() => checkQuote(ctx, request(), quote({}, { data: routerCall(ATTACKER) }), true)).toThrow(/router would pay/);
  });

  it('checks WRAP routes against WMNT and the native value', () => {
    const wrapReq = request({ inputToken: NATIVE, outputToken: WMNT, amount: '10000000000000000' });
    const wrapQuote = quote(
      { inputToken: NATIVE, outputToken: WMNT, inAmount: '10000000000000000', outAmount: '10000000000000000', otherAmountThreshold: '10000000000000000', routes: { type: 'WRAP', wrappedToken: WMNT } },
      { to: WMNT, data: '0xd0e30db0', value: '10000000000000000' },
    );
    expect(checkQuote(ctx, wrapReq, wrapQuote, true).approveToken).toBeNull();
    expect(() => checkQuote(ctx, wrapReq, { ...wrapQuote, executionPayload: { ...wrapQuote.executionPayload!, value: '1' } as never }, true)).toThrow(/WRAP deposit/);
  });
});

function voucher(message: Record<string, string>, domain: Record<string, unknown>, encoding: 'base64' | 'json' = 'base64'): EvmRewardClaimInfo {
  const json = JSON.stringify({ domain, message, primaryType: 'Claim' });
  return {
    positionTokenId: message.positionTokenId,
    tokenAddress: message.rewardToken,
    tokenDecimals: 6,
    tokenSymbol: 'USDC',
    syncedAmount: message.syncedAmount,
    ruleId: 1,
    ruleType: 1,
    epochTime: Number(message.epochTime) * 1000,
    payLoad: encoding === 'base64' ? Buffer.from(json).toString('base64') : json,
    txSignature: `0x${'ab'.repeat(65)}`,
  };
}

const MESSAGE = {
  beneficiary: USER,
  positionTokenId: '1006',
  rewardToken: USDC,
  syncedAmount: '1500',
  ruleId: '7',
  ruleType: '1',
  epochTime: '1793232000',
  deadline: '1893456000',
};

describe('reward vouchers', () => {
  const domain = () => ({ name: 'ByrealRewardClaimVault', version: '1', chainId: 5000, verifyingContract: VAULT });
  const expected = () => ({ chainId: 5000, vault: VAULT, beneficiary: USER });

  it('builds the claim from the signed message (base64 or JSON payload)', () => {
    for (const enc of ['base64', 'json'] as const) {
      const signed = parseRewardVoucher(voucher(MESSAGE, domain(), enc), expected());
      expect(signed.claim).toMatchObject({ positionTokenId: 1006n, syncedAmount: 1500n, epochTime: 1793232000n, deadline: 1893456000n });
    }
    expect(decodeVoucherPayload(voucher(MESSAGE, domain()).payLoad).message?.ruleId).toBe('7');
  });

  it('rejects vouchers for another vault, chain or beneficiary', () => {
    expect(() => parseRewardVoucher(voucher(MESSAGE, { ...domain(), verifyingContract: ATTACKER }), expected())).toThrow(/vault/);
    expect(() => parseRewardVoucher(voucher(MESSAGE, { ...domain(), chainId: 1 }), expected())).toThrow(/chainId/);
    expect(() => parseRewardVoucher(voucher({ ...MESSAGE, beneficiary: ATTACKER }, domain()), expected())).toThrow(/beneficiary/);
  });

  it('keeps the highest cumulative voucher per ledger key', () => {
    const low = parseRewardVoucher(voucher(MESSAGE, domain()), expected());
    const high = parseRewardVoucher(voucher({ ...MESSAGE, syncedAmount: '2000' }, domain()), expected());
    const other = parseRewardVoucher(voucher({ ...MESSAGE, positionTokenId: '1007' }, domain()), expected());
    const kept = latestVouchers([low, high, other]);
    expect(kept.map((c) => [c.claim.positionTokenId, c.claim.syncedAmount])).toEqual([
      [1006n, 2000n],
      [1007n, 1500n],
    ]);
  });
});

describe('toEvmError', () => {
  afterEach(() => delete process.env.DEBUG);

  it('translates SDK balance errors', () => {
    const e = toEvmError(new Error('[evm-clmm-sdk] TV2C（0x1BE0） 余额不足：本次需要 241.6，钱包只有 22.4。'));
    expect(e.code).toBe('INSUFFICIENT_BALANCE');
    expect(e.message).toBe('Insufficient balance: TV2C (0x1BE0) needs 241.6, wallet has 22.4');
  });

  it('treats SDK-wrapped RPC failures as retryable RPC errors with a short message', () => {
    const e = toEvmError(new Error('[evm-clmm-sdk] 读取 decimals 失败：ContractFunctionExecutionError: RPC Request failed.\n\nRequest body: {...}\n\nDetails: rate limit exceeded, please try it later.'));
    expect(e.code).toBe('RPC_ERROR');
    expect(e.retryable).toBe(true);
    expect(e.message).toBe('Mantle RPC error: rate limit exceeded, please try it later.');
  });
});
