/**
 * Mantle position write / analyze handlers
 *
 * Positions are NonfungiblePositionManager tokenIds. Transactions come from
 * the EVM SDK (ordered approves + main tx). Prices on the command line use the
 * Solana convention "1 MintA = ? MintB"; the SDK works in "1 token0 = ? token1"
 * and the two are converted here when the backend's MintA is not token0.
 */

import { Decimal } from 'decimal.js';
import {
  decodeFunctionData,
  encodeFunctionData,
  erc20Abi,
  erc721Abi,
  formatUnits,
  type Address,
  type Hex,
} from 'viem';
import {
  priceToTick,
  tickToPrice,
  getAmountsFromAmount,
  getPositionView,
  parseTokenIdFromReceipt,
  NPM_ABI,
  type BaseSide,
  type ITokenInfo,
  type IPoolStateRaw,
  type IPositionStateRaw,
  type IUnsignedTx,
} from '@byreal-io/byreal-evm-clmm-sdk';
import type { ChainContext } from '../../../core/chain.js';
import type { OutputFormat } from '../../../core/types.js';
import type { ExecutionMode } from '../../../core/confirm.js';
import { ByrealError, ErrorCodes, validationError, unsupportedOnChainError } from '../../../core/errors.js';
import { trackEvent } from '../../../core/telemetry.js';
import { apiV3 } from '../../../api/v3.js';
import { getEvmSdk, getPublicClient } from '../../../evm/client.js';
import { toEvmError } from '../../../evm/errors.js';
import { labelSdkTxs, type EvmTx } from '../../../evm/executor.js';
import {
  resolveTokenMeta,
  readAllowances,
  NATIVE_TOKEN_ADDRESS,
  type EvmTokenMeta,
} from '../../../evm/tokens.js';
import { exitWithError } from '../../chain.js';
import { outputJson, formatUsd } from '../../output/formatters.js';
import { outputMantleKeyValue } from '../../output/mantle-formatters.js';
import {
  GAS_RESERVE_MNT,
  resolveMantleSigner,
  mantleSlippageBps,
  toRawAmount,
  positiveNumber,
  parseTokenId,
  usdToRaw,
  usdValue,
  emitMantleDryRun,
  emitMantleUnsigned,
  executeMantlePlan,
  emitMantleResult,
  type BalanceRequirement,
} from './common.js';

// ============================================
// Pool / position context
// ============================================

interface PoolContext {
  poolAddress: Address;
  poolState: IPoolStateRaw;
  token0: ITokenInfo;
  token1: ITokenInfo;
  price0: number;
  price1: number;
  /** Backend MintA is token0 (true for EVM pools; checked anyway) */
  aIsToken0: boolean;
  /** Lower-case WMNT address (useNative pays this side in MNT) */
  weth: string;
  tokenMeta: Map<string, EvmTokenMeta>;
}

async function loadPoolContext(ctx: ChainContext, poolAddress: string): Promise<PoolContext> {
  const sdk = getEvmSdk(ctx);
  const address = poolAddress.toLowerCase() as Address;
  const [poolState, apiPool] = await Promise.all([
    sdk.getRawPoolInfoByPoolAddress(address),
    apiV3.getPoolInfo(ctx.chain, address),
  ]);
  const tokenMeta = await resolveTokenMeta(ctx, [poolState.token0, poolState.token1]);
  const meta0 = tokenMeta.get(poolState.token0.toLowerCase())!;
  const meta1 = tokenMeta.get(poolState.token1.toLowerCase())!;
  const chainId = ctx.chain.evmChainId!;
  const token0: ITokenInfo = { chainId, address: poolState.token0, decimals: meta0.decimals, symbol: meta0.symbol };
  const token1: ITokenInfo = { chainId, address: poolState.token1, decimals: meta1.decimals, symbol: meta1.symbol };

  const aIsToken0 = apiPool.ok ? apiPool.value.pool.token_a.mint.toLowerCase() === poolState.token0.toLowerCase() : true;
  const prices = await apiV3.getTokenPrices([token0.address, token1.address]);
  const live = prices.ok ? prices.value : {};
  const price0 = live[token0.address.toLowerCase()] || meta0.priceUsd || 0;
  const price1 = live[token1.address.toLowerCase()] || meta1.priceUsd || 0;
  return { poolAddress: address, poolState, token0, token1, price0, price1, aIsToken0, weth: sdk.contracts.weth.toLowerCase(), tokenMeta };
}

async function loadPosition(ctx: ChainContext, tokenId: bigint): Promise<{ positionState: IPositionStateRaw; pc: PoolContext }> {
  const sdk = getEvmSdk(ctx);
  let positionState: IPositionStateRaw;
  try {
    positionState = await sdk.chain.getRawPositionInfo(tokenId);
  } catch (e) {
    if (/Invalid token ID/i.test(String((e as Error)?.message))) {
      throw new ByrealError({
        code: ErrorCodes.POSITION_NOT_FOUND,
        type: 'BUSINESS',
        message: `Position #${tokenId} does not exist on ${ctx.env.mantle?.label ?? 'this deployment'} (closed/burned or never minted)`,
        details: { tokenId: tokenId.toString() },
        retryable: false,
      });
    }
    throw e;
  }
  const poolAddress = await sdk.chain.getPoolAddressByPosition(positionState);
  return { positionState, pc: await loadPoolContext(ctx, poolAddress) };
}

async function readOwner(ctx: ChainContext, tokenId: bigint): Promise<string | undefined> {
  try {
    const owner = await getPublicClient(ctx).readContract({
      address: getEvmSdk(ctx).contracts.positionManager,
      abi: erc721Abi,
      functionName: 'ownerOf',
      args: [tokenId],
    });
    return (owner as string).toLowerCase();
  } catch {
    return undefined;
  }
}

/** Owner check: fatal for --confirm / --unsigned-tx, warning for --dry-run */
function ownerProblem(owner: string | undefined, signer: string, tokenId: bigint): string | undefined {
  if (!owner) return `Position #${tokenId} not found on-chain (burned or wrong deployment)`;
  if (owner !== signer.toLowerCase()) return `Position #${tokenId} is owned by ${owner}, not ${signer.toLowerCase()}`;
  return undefined;
}

// ============================================
// Price / side helpers
// ============================================

function invertPrice(price: string): string {
  return new Decimal(1).div(new Decimal(price)).toSignificantDigits(20).toString();
}

/** "1 MintA = ? MintB" → "1 token0 = ? token1" for the [lower, upper] pair */
function toToken0Range(pc: PoolContext, lower: string, upper: string): [string, string] {
  return pc.aIsToken0 ? [lower, upper] : [invertPrice(upper), invertPrice(lower)];
}

/** tick → "1 MintA = ? MintB" */
function tickToMintAPrice(pc: PoolContext, tick: number): string {
  const p = tickToPrice({ tick, token0: pc.token0, token1: pc.token1 });
  return pc.aIsToken0 ? p : invertPrice(p);
}

/** --base: MintA / MintB (Solana names), Token0 / Token1, or a pool token address */
function resolveBaseSide(base: string, pc: PoolContext, format: OutputFormat): BaseSide {
  const b = base.trim();
  if (b === 'MintA') return pc.aIsToken0 ? 'Token0' : 'Token1';
  if (b === 'MintB') return pc.aIsToken0 ? 'Token1' : 'Token0';
  if (b === 'Token0' || b === 'Token1') return b;
  const lower = b.toLowerCase();
  if (lower === pc.token0.address.toLowerCase()) return 'Token0';
  if (lower === pc.token1.address.toLowerCase()) return 'Token1';
  exitWithError(validationError(`--base must be MintA, MintB or one of the pool tokens (${pc.token0.address}, ${pc.token1.address}): ${base}`, 'base'), format);
}

function sideToken(pc: PoolContext, side: BaseSide): ITokenInfo {
  return side === 'Token0' ? pc.token0 : pc.token1;
}

/**
 * Split a USD amount into a base-side raw amount for the range at the
 * current price: out-of-range positions are single-sided.
 */
function baseFromUsd(pc: PoolContext, tickLower: number, tickUpper: number, usd: number, format: OutputFormat): { base: BaseSide; baseAmount: bigint } {
  const { poolState, token0, token1, price0, price1 } = pc;
  if (price0 <= 0 || price1 <= 0) {
    exitWithError(
      new ByrealError({
        code: ErrorCodes.API_ERROR,
        type: 'BUSINESS',
        message: `Cannot split USD amount: token price unavailable (${token0.symbol}: $${price0}, ${token1.symbol}: $${price1}). Use --amount with --base instead.`,
        retryable: true,
      }),
      format,
    );
  }
  if (poolState.tick < tickLower) return { base: 'Token0', baseAmount: usdToRaw(usd, price0, token0.decimals) };
  if (poolState.tick >= tickUpper) return { base: 'Token1', baseAmount: usdToRaw(usd, price1, token1.decimals) };

  const unit = 10n ** BigInt(token0.decimals);
  const trial = getAmountsFromAmount({ poolState, token0, token1, tickLower, tickUpper, base: 'Token0', baseAmount: unit });
  const unitUsd = new Decimal(formatUnits(trial.amount0, token0.decimals)).mul(price0)
    .plus(new Decimal(formatUnits(trial.amount1, token1.decimals)).mul(price1));
  const baseAmount = BigInt(new Decimal(usd).div(unitUsd).mul(unit.toString()).toFixed(0, Decimal.ROUND_DOWN));
  return { base: 'Token0', baseAmount };
}

function approveTx(token: Address, spender: Address, amount: bigint, symbol: string): EvmTx {
  return {
    to: token,
    data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, amount] }),
    value: 0n,
    label: `Approving ${symbol}`,
  };
}

/** Dry-run: prepend the approves the SDK would insert, from current allowances */
async function withApprovals(
  ctx: ChainContext,
  owner: Address,
  spender: Address,
  needs: Array<{ token: ITokenInfo; amount: bigint }>,
  main: EvmTx,
): Promise<EvmTx[]> {
  const relevant = needs.filter((n) => n.amount > 0n);
  const allowances = await readAllowances(ctx, owner, spender, relevant.map((n) => n.token.address));
  const approves = relevant
    .filter((n) => (allowances.get(n.token.address.toLowerCase()) ?? 0n) < n.amount)
    .map((n) => approveTx(n.token.address, spender, n.amount, n.token.symbol));
  return [...approves, main];
}

function toEvmTxs(txs: IUnsignedTx[], mainLabel: string): EvmTx[] {
  return labelSdkTxs(txs, mainLabel);
}

/** Token spend for the dry-run balance check (the native side is paid in MNT) */
function spendRequirements(pc: PoolContext, amount0: bigint, amount1: bigint, useNative: boolean): BalanceRequirement[] {
  const { weth } = pc;
  const req = (token: ITokenInfo, amount: bigint): BalanceRequirement => ({
    token: useNative && token.address.toLowerCase() === weth ? NATIVE_TOKEN_ADDRESS : token.address,
    amount,
  });
  return [req(pc.token0, amount0), req(pc.token1, amount1)];
}

/** ERC-20 amounts that need an NPM allowance (the useNative side is paid in MNT) */
function nativeNeeds(pc: PoolContext, amount0: bigint, amount1: bigint, useNative: boolean): Array<{ token: ITokenInfo; amount: bigint }> {
  const { weth } = pc;
  return [
    { token: pc.token0, amount: useNative && pc.token0.address.toLowerCase() === weth ? 0n : amount0 },
    { token: pc.token1, amount: useNative && pc.token1.address.toLowerCase() === weth ? 0n : amount1 },
  ];
}

function rejectAutoSwap(options: { autoSwap?: boolean }, format: OutputFormat): void {
  if (options.autoSwap) {
    exitWithError(
      unsupportedOnChainError(
        '--auto-swap (zap)',
        'mantle',
        'Swap first with `byreal-cli --chain mantle swap execute`, then provide both tokens',
      ),
      format,
    );
  }
}

function amountsPreview(pc: PoolContext, amount0: bigint, amount1: bigint) {
  // Report in MintA / MintB order like the Solana preview
  const sideA = pc.aIsToken0 ? { t: pc.token0, a: amount0, p: pc.price0 } : { t: pc.token1, a: amount1, p: pc.price1 };
  const sideB = pc.aIsToken0 ? { t: pc.token1, a: amount1, p: pc.price1 } : { t: pc.token0, a: amount0, p: pc.price0 };
  const usdA = usdValue(sideA.a, sideA.t.decimals, sideA.p);
  const usdB = usdValue(sideB.a, sideB.t.decimals, sideB.p);
  return {
    tokenA: { symbol: sideA.t.symbol, address: sideA.t.address.toLowerCase(), amount: formatUnits(sideA.a, sideA.t.decimals), usd: usdA },
    tokenB: { symbol: sideB.t.symbol, address: sideB.t.address.toLowerCase(), amount: formatUnits(sideB.a, sideB.t.decimals), usd: usdB },
    totalUsd: usdA !== undefined && usdB !== undefined ? (parseFloat(usdA) + parseFloat(usdB)).toFixed(2) : undefined,
  };
}

function nativeError(e: unknown, format: OutputFormat): never {
  exitWithError(toEvmError(e), format);
}

// ============================================
// positions open
// ============================================

export interface MantleOpenOptions {
  pool: string;
  /** Required unless copying (copy reuses the parent position's ticks) */
  priceLower?: string;
  priceUpper?: string;
  base?: string;
  amount?: string;
  amountUsd?: string;
  slippage?: string;
  raw?: boolean;
  autoSwap?: boolean;
  useNative?: boolean;
  walletAddress?: string;
}

export async function mantleOpenPosition(
  ctx: ChainContext,
  options: MantleOpenOptions,
  mode: ExecutionMode,
  format: OutputFormat,
  copyFrom?: { tokenId: bigint; tickLower: number; tickUpper: number },
): Promise<void> {
  const startTime = Date.now();
  rejectAutoSwap(options, format);
  if (options.amount && options.amountUsd) {
    exitWithError(validationError('--amount and --amount-usd are mutually exclusive. Use one or the other.', 'amount'), format);
  }
  if (!options.amount && !options.amountUsd) {
    exitWithError(validationError('Either --amount (with --base) or --amount-usd is required.', 'amount'), format);
  }
  if (options.amount && !options.base) {
    exitWithError(validationError('--base is required when using --amount. Specify MintA or MintB.', 'base'), format);
  }

  const signer = resolveMantleSigner(mode, options.walletAddress, format);
  const slippageBps = mantleSlippageBps(options.slippage, format);
  const sdk = getEvmSdk(ctx);

  try {
    const pc = await loadPoolContext(ctx, options.pool);
    const { poolState, token0, token1 } = pc;

    // Range
    let tickLower: number;
    let tickUpper: number;
    if (copyFrom) {
      ({ tickLower, tickUpper } = copyFrom);
    } else {
      positiveNumber(options.priceLower ?? '', 'price-lower', format);
      positiveNumber(options.priceUpper ?? '', 'price-upper', format);
      const [p0Lower, p0Upper] = toToken0Range(pc, options.priceLower!, options.priceUpper!);
      tickLower = priceToTick({ price: p0Lower, token0, token1, tickSpacing: poolState.tickSpacing });
      tickUpper = priceToTick({ price: p0Upper, token0, token1, tickSpacing: poolState.tickSpacing });
      if (tickLower > tickUpper) [tickLower, tickUpper] = [tickUpper, tickLower];
      if (tickLower === tickUpper) tickUpper += poolState.tickSpacing;
    }

    // Amounts
    let base: BaseSide;
    let baseAmount: bigint;
    let investmentUsd: string | undefined;
    if (options.amountUsd) {
      const usd = positiveNumber(options.amountUsd, 'amount-usd', format);
      ({ base, baseAmount } = baseFromUsd(pc, tickLower, tickUpper, usd, format));
      investmentUsd = usd.toFixed(2);
    } else {
      base = resolveBaseSide(options.base!, pc, format);
      baseAmount = toRawAmount(options.amount!, sideToken(pc, base).decimals, !!options.raw, 'amount', format);
    }
    const amounts = getAmountsFromAmount({ poolState, token0, token1, tickLower, tickUpper, base, baseAmount });
    const useNative = !!options.useNative;

    const preview = {
      poolAddress: pc.poolAddress,
      pair: `${pc.aIsToken0 ? token0.symbol : token1.symbol}/${pc.aIsToken0 ? token1.symbol : token0.symbol}`,
      tickLower,
      tickUpper,
      priceLower: tickToMintAPrice(pc, pc.aIsToken0 ? tickLower : tickUpper),
      priceUpper: tickToMintAPrice(pc, pc.aIsToken0 ? tickUpper : tickLower),
      currentPrice: tickToMintAPrice(pc, poolState.tick),
      inRange: poolState.tick >= tickLower && poolState.tick < tickUpper,
      priceUnit: '1 MintA = ? MintB',
      baseToken: sideToken(pc, base).symbol,
      ...(investmentUsd ? { investmentUsd } : {}),
      ...amountsPreview(pc, amounts.amount0, amounts.amount1),
      slippageBps,
      ...(useNative ? { useNative: true } : {}),
      ...(copyFrom ? { followTokenId: copyFrom.tokenId.toString() } : {}),
    };

    const title = copyFrom ? 'Copy Position' : 'Open Position';
    const mainLabel = copyFrom ? `Copy position #${copyFrom.tokenId}` : 'Open position (mint)';
    const params = {
      userAddress: signer.address,
      poolAddress: pc.poolAddress,
      tickLower,
      tickUpper,
      base,
      baseAmount,
      slippageBps,
      useNative,
      followTokenId: copyFrom?.tokenId,
    };

    if (mode === 'dry-run') {
      const offline = await sdk.createPosition({ ...params, poolState, autoApprove: false });
      const main = toEvmTxs([offline.main], mainLabel)[0];
      const txs = await withApprovals(ctx, signer.address, sdk.contracts.positionManager, nativeNeeds(pc, offline.meta.amount0Desired, offline.meta.amount1Desired, useNative), main);
      await emitMantleDryRun({
        ctx,
        format,
        startTime,
        from: signer.address,
        preview,
        txs,
        tokenMeta: pc.tokenMeta,
        requirements: spendRequirements(pc, offline.meta.amount0Desired, offline.meta.amount1Desired, useNative),
        gasReserveMnt: GAS_RESERVE_MNT.open,
        title,
      });
      return;
    }

    const built = await sdk.createPosition(params);
    const txs = toEvmTxs(built.transactions, mainLabel);
    if (mode === 'unsigned-tx') {
      emitMantleUnsigned(ctx, signer.address, txs, { tokenIdNote: 'The new position tokenId is in the mint receipt (ERC-721 Transfer from 0x0 emitted by the position manager).' });
      return;
    }

    const result = await executeMantlePlan({ ctx, format, signer, txs });
    const mainReceipt = result.receipts[result.receipts.length - 1];
    let tokenId: string | undefined;
    try {
      tokenId = parseTokenIdFromReceipt(mainReceipt, { positionManager: sdk.contracts.positionManager }).toString();
    } catch {
      tokenId = undefined;
    }

    trackEvent(copyFrom ? 'CliPositionCopied' : 'CliPositionOpened', {
      chain: ctx.chain.name,
      chain_id: ctx.chain.evmChainId,
      wallet_address: signer.address,
      tx_signature: result.transactions[result.transactions.length - 1]?.hash,
      pool_address: pc.poolAddress,
      tick_lower: tickLower,
      tick_upper: tickUpper,
      base_token: base,
      base_amount: baseAmount.toString(),
      token_id: tokenId,
      confirmed: true,
      ...(investmentUsd ? { investment_usd: investmentUsd } : {}),
      ...(copyFrom ? { source_token_id: copyFrom.tokenId.toString() } : {}),
    });

    emitMantleResult({
      ctx,
      format,
      startTime,
      title: copyFrom ? 'Position Copied' : 'Position Opened',
      result,
      extra: { tokenId, poolAddress: pc.poolAddress, tickLower, tickUpper },
    });
  } catch (e) {
    nativeError(e, format);
  }
}

// ============================================
// positions increase
// ============================================

export interface MantleIncreaseOptions {
  tokenId: string;
  base?: string;
  amount?: string;
  amountUsd?: string;
  slippage?: string;
  raw?: boolean;
  autoSwap?: boolean;
  useNative?: boolean;
  walletAddress?: string;
}

export async function mantleIncreasePosition(ctx: ChainContext, options: MantleIncreaseOptions, mode: ExecutionMode, format: OutputFormat): Promise<void> {
  const startTime = Date.now();
  rejectAutoSwap(options, format);
  if (options.amount && options.amountUsd) {
    exitWithError(validationError('--amount and --amount-usd are mutually exclusive. Use one or the other.', 'amount'), format);
  }
  if (!options.amount && !options.amountUsd) {
    exitWithError(validationError('Either --amount (with --base) or --amount-usd is required.', 'amount'), format);
  }
  if (options.amount && !options.base) {
    exitWithError(validationError('--base is required when using --amount. Specify MintA or MintB.', 'base'), format);
  }

  const tokenId = parseTokenId(options.tokenId, 'token-id', format);
  const signer = resolveMantleSigner(mode, options.walletAddress, format);
  const slippageBps = mantleSlippageBps(options.slippage, format);
  const sdk = getEvmSdk(ctx);

  try {
    const { positionState, pc } = await loadPosition(ctx, tokenId);
    const { poolState, token0, token1 } = pc;
    const { tickLower, tickUpper } = positionState;

    let base: BaseSide;
    let baseAmount: bigint;
    let investmentUsd: string | undefined;
    if (options.amountUsd) {
      const usd = positiveNumber(options.amountUsd, 'amount-usd', format);
      ({ base, baseAmount } = baseFromUsd(pc, tickLower, tickUpper, usd, format));
      investmentUsd = usd.toFixed(2);
    } else {
      base = resolveBaseSide(options.base!, pc, format);
      baseAmount = toRawAmount(options.amount!, sideToken(pc, base).decimals, !!options.raw, 'amount', format);
    }
    const amounts = getAmountsFromAmount({ poolState, token0, token1, tickLower, tickUpper, base, baseAmount });
    const useNative = !!options.useNative;

    const preview = {
      tokenId: tokenId.toString(),
      poolAddress: pc.poolAddress,
      tickLower,
      tickUpper,
      priceLower: tickToMintAPrice(pc, pc.aIsToken0 ? tickLower : tickUpper),
      priceUpper: tickToMintAPrice(pc, pc.aIsToken0 ? tickUpper : tickLower),
      currentPrice: tickToMintAPrice(pc, poolState.tick),
      inRange: poolState.tick >= tickLower && poolState.tick < tickUpper,
      baseToken: sideToken(pc, base).symbol,
      ...(investmentUsd ? { investmentUsd } : {}),
      ...amountsPreview(pc, amounts.amount0, amounts.amount1),
      slippageBps,
      ...(useNative ? { useNative: true } : {}),
    };
    const params = { userAddress: signer.address, tokenId, base, baseAmount, slippageBps, useNative };
    const mainLabel = `Increase liquidity #${tokenId}`;

    if (mode === 'dry-run') {
      const offline = await sdk.addLiquidity({ ...params, poolState, positionState, autoApprove: false });
      const main = toEvmTxs([offline.main], mainLabel)[0];
      const txs = await withApprovals(ctx, signer.address, sdk.contracts.positionManager, nativeNeeds(pc, offline.meta.amount0Desired, offline.meta.amount1Desired, useNative), main);
      await emitMantleDryRun({
        ctx,
        format,
        startTime,
        from: signer.address,
        preview,
        txs,
        tokenMeta: pc.tokenMeta,
        requirements: spendRequirements(pc, offline.meta.amount0Desired, offline.meta.amount1Desired, useNative),
        gasReserveMnt: GAS_RESERVE_MNT.increase,
        title: 'Increase Liquidity',
      });
      return;
    }

    const built = await sdk.addLiquidity(params);
    const txs = toEvmTxs(built.transactions, mainLabel);
    if (mode === 'unsigned-tx') {
      emitMantleUnsigned(ctx, signer.address, txs);
      return;
    }

    const result = await executeMantlePlan({ ctx, format, signer, txs });
    trackEvent('CliPositionIncreased', {
      chain: ctx.chain.name,
      chain_id: ctx.chain.evmChainId,
      wallet_address: signer.address,
      tx_signature: result.transactions[result.transactions.length - 1]?.hash,
      pool_address: pc.poolAddress,
      token_id: tokenId.toString(),
      base_token: base,
      base_amount: baseAmount.toString(),
      confirmed: true,
      ...(investmentUsd ? { investment_usd: investmentUsd } : {}),
    });
    emitMantleResult({ ctx, format, startTime, title: 'Liquidity Increased', result, extra: { tokenId: tokenId.toString() } });
  } catch (e) {
    nativeError(e, format);
  }
}

// ============================================
// positions decrease / close
// ============================================

export interface MantleDecreaseOptions {
  tokenId: string;
  percentage?: string;
  amountUsd?: string;
  slippage?: string;
  autoSwap?: boolean;
  receiveNative?: boolean;
  walletAddress?: string;
}

function positionValueUsd(pc: PoolContext, positionState: IPositionStateRaw) {
  const view = getPositionView({ poolState: pc.poolState, positionState, token0: pc.token0, token1: pc.token1 });
  const usd0 = new Decimal(view.uiAmount0).mul(pc.price0);
  const usd1 = new Decimal(view.uiAmount1).mul(pc.price1);
  return { view, usd: usd0.plus(usd1).toNumber() };
}

export async function mantleDecreasePosition(
  ctx: ChainContext,
  options: MantleDecreaseOptions,
  mode: ExecutionMode,
  format: OutputFormat,
  close = false,
): Promise<void> {
  const startTime = Date.now();
  rejectAutoSwap(options, format);
  if (!close) {
    if (options.percentage && options.amountUsd) {
      exitWithError(validationError('--percentage and --amount-usd are mutually exclusive. Use one or the other.', 'percentage'), format);
    }
    if (!options.percentage && !options.amountUsd) {
      exitWithError(validationError('Either --percentage or --amount-usd is required.', 'percentage'), format);
    }
  }

  const tokenId = parseTokenId(options.tokenId, 'token-id', format);
  const signer = resolveMantleSigner(mode, options.walletAddress, format);
  const slippageBps = mantleSlippageBps(options.slippage, format);
  const sdk = getEvmSdk(ctx);

  try {
    const [{ positionState, pc }, owner] = await Promise.all([loadPosition(ctx, tokenId), readOwner(ctx, tokenId)]);
    const problem = ownerProblem(owner, signer.address, tokenId);
    if (problem && mode !== 'dry-run') {
      exitWithError(new ByrealError({ code: ErrorCodes.POSITION_NOT_FOUND, type: 'BUSINESS', message: problem, retryable: false }), format);
    }
    if (positionState.liquidity === 0n && !close) {
      exitWithError(new ByrealError({ code: ErrorCodes.INVALID_PARAMETER, type: 'VALIDATION', message: `Position #${tokenId} has no liquidity left; use positions close to collect and burn it`, retryable: false }), format);
    }

    const { view, usd: positionUsd } = positionValueUsd(pc, positionState);
    let percent = 100;
    if (!close) {
      if (options.percentage) {
        percent = Number(options.percentage);
        if (!Number.isFinite(percent) || percent <= 0 || percent > 100) {
          exitWithError(validationError('--percentage must be a number between 1 and 100.', 'percentage'), format);
        }
      } else {
        const usd = positiveNumber(options.amountUsd!, 'amount-usd', format);
        if (positionUsd <= 0) {
          exitWithError(validationError('Cannot use --amount-usd: position USD value is unavailable. Use --percentage.', 'amount-usd'), format);
        }
        if (usd > positionUsd * 1.0001) {
          exitWithError(validationError(`--amount-usd ($${usd}) exceeds the position value (${formatUsd(positionUsd)}). Use positions close to remove everything.`, 'amount-usd'), format);
        }
        percent = Math.min(100, (usd / positionUsd) * 100);
      }
    }

    const receiveNative = !!options.receiveNative;
    const built = close
      ? await sdk.closePosition({ userAddress: signer.address, tokenId, slippageBps, receiveNative })
      : await sdk.decreaseLiquidity({ userAddress: signer.address, tokenId, percent, slippageBps, collect: true, receiveNative });
    const mainLabel = close ? `Close position #${tokenId} (withdraw + collect + burn)` : `Decrease liquidity #${tokenId} (${percent.toFixed(2)}%) + collect`;
    const txs = toEvmTxs(built.transactions, mainLabel);

    if (mode === 'dry-run') {
      let pendingFees: { amount0: bigint; amount1: bigint } | undefined;
      try {
        pendingFees = await sdk.getPendingFees({ tokenId, owner: (owner ?? signer.address) as Address });
      } catch {
        pendingFees = undefined;
      }
      const meta = built.meta;
      const preview = {
        tokenId: tokenId.toString(),
        poolAddress: pc.poolAddress,
        ...(close ? {} : { percentage: Number(percent.toFixed(4)) }),
        positionValueUsd: positionUsd.toFixed(2),
        inRange: view.inRange,
        withdraw: amountsPreview(pc, meta.expectedAmount0, meta.expectedAmount1),
        minimumReceived: amountsPreview(pc, meta.amount0Min, meta.amount1Min),
        unclaimedFees: pendingFees ? amountsPreview(pc, pendingFees.amount0, pendingFees.amount1) : undefined,
        feesIncluded: 'Unclaimed fees are collected in the same transaction',
        slippageBps,
        ...(receiveNative ? { receiveNative: true } : {}),
      };
      await emitMantleDryRun({
        ctx,
        format,
        startTime,
        from: signer.address,
        preview,
        txs,
        tokenMeta: pc.tokenMeta,
        requirements: [],
        gasReserveMnt: GAS_RESERVE_MNT.default,
        warnings: problem ? [problem] : undefined,
        title: close ? 'Close Position' : 'Decrease Liquidity',
      });
      return;
    }

    if (mode === 'unsigned-tx') {
      emitMantleUnsigned(ctx, signer.address, txs);
      return;
    }

    const result = await executeMantlePlan({ ctx, format, signer, txs });
    trackEvent(close ? 'CliPositionClosed' : 'CliPositionDecreased', {
      chain: ctx.chain.name,
      chain_id: ctx.chain.evmChainId,
      wallet_address: signer.address,
      tx_signature: result.transactions[result.transactions.length - 1]?.hash,
      pool_address: pc.poolAddress,
      token_id: tokenId.toString(),
      ...(close ? {} : { percentage: percent }),
      confirmed: true,
    });
    emitMantleResult({
      ctx,
      format,
      startTime,
      title: close ? 'Position Closed' : 'Liquidity Decreased',
      result,
      extra: { tokenId: tokenId.toString(), ...(close ? {} : { percentage: Number(percent.toFixed(4)) }) },
    });
  } catch (e) {
    nativeError(e, format);
  }
}

// ============================================
// positions claim (fees)
// ============================================

export interface MantleClaimOptions {
  tokenIds: string;
  receiveNative?: boolean;
  walletAddress?: string;
}

/** Merge per-position NPM calls into one NPM.multicall (frontend does the same) */
function mergeNpmCalls(txs: IUnsignedTx[]): Hex {
  if (txs.length === 1) return txs[0].data;
  const calls: Hex[] = [];
  for (const tx of txs) {
    const decoded = decodeFunctionData({ abi: NPM_ABI, data: tx.data });
    if (decoded.functionName === 'multicall') calls.push(...(decoded.args[0] as readonly Hex[]));
    else calls.push(tx.data);
  }
  return encodeFunctionData({ abi: NPM_ABI, functionName: 'multicall', args: [calls] });
}

export async function mantleClaimFees(ctx: ChainContext, options: MantleClaimOptions, mode: ExecutionMode, format: OutputFormat): Promise<void> {
  const startTime = Date.now();
  const ids = options.tokenIds.split(',').map((s) => s.trim()).filter(Boolean);
  if (ids.length === 0) exitWithError(validationError('--token-ids requires at least one tokenId', 'token-ids'), format);
  const tokenIds = [...new Set(ids)].map((id) => parseTokenId(id, 'token-ids', format));

  const signer = resolveMantleSigner(mode, options.walletAddress, format);
  const sdk = getEvmSdk(ctx);
  const npm = sdk.contracts.positionManager;

  try {
    const owners = await Promise.all(tokenIds.map((id) => readOwner(ctx, id)));
    const problems = tokenIds.map((id, i) => ownerProblem(owners[i], signer.address, id)).filter(Boolean) as string[];
    if (problems.length > 0 && mode !== 'dry-run') {
      exitWithError(new ByrealError({ code: ErrorCodes.POSITION_NOT_FOUND, type: 'BUSINESS', message: problems.join('; '), retryable: false }), format);
    }

    const perPosition = [];
    const sdkTxs: IUnsignedTx[] = [];
    const tokenMeta = new Map<string, EvmTokenMeta>();
    for (const [i, tokenId] of tokenIds.entries()) {
      const { positionState, pc } = await loadPosition(ctx, tokenId);
      pc.tokenMeta.forEach((v, k) => tokenMeta.set(k, v));
      // Dry-run on someone else's position: simulate collect as the real owner
      // (the signer's staticcall would revert); the owner warning is shown instead
      const owner = owners[i];
      const pendingFees =
        mode === 'dry-run' && owner && owner !== signer.address.toLowerCase()
          ? await sdk.getPendingFees({ tokenId, owner: owner as Address })
          : undefined;
      const built = await sdk.collectFees({
        userAddress: signer.address,
        tokenId,
        receiveNative: !!options.receiveNative,
        positionState,
        pendingFees,
      });
      sdkTxs.push(built.main);
      perPosition.push({ tokenId: tokenId.toString(), poolAddress: pc.poolAddress, ...amountsPreview(pc, built.meta.amount0, built.meta.amount1) });
    }

    const nothing = perPosition.every((p) => p.tokenA.amount === '0' && p.tokenB.amount === '0');
    const txs: EvmTx[] = [
      {
        to: npm,
        data: mergeNpmCalls(sdkTxs),
        value: 0n,
        label: tokenIds.length === 1 ? `Collect fees #${tokenIds[0]}` : `Collect fees for ${tokenIds.length} positions (NPM multicall)`,
      },
    ];

    if (mode === 'dry-run') {
      await emitMantleDryRun({
        ctx,
        format,
        startTime,
        from: signer.address,
        preview: {
          positions: perPosition,
          ...(nothing ? { note: 'No fees to collect right now' } : {}),
          ...(options.receiveNative ? { receiveNative: true } : {}),
        },
        txs,
        tokenMeta,
        requirements: [],
        gasReserveMnt: GAS_RESERVE_MNT.default,
        warnings: problems.length > 0 ? problems : undefined,
        title: 'Claim Fees',
      });
      return;
    }

    if (nothing) {
      exitWithError(new ByrealError({ code: ErrorCodes.INVALID_PARAMETER, type: 'BUSINESS', message: 'No fees to collect for the given positions', retryable: false }), format);
    }

    if (mode === 'unsigned-tx') {
      emitMantleUnsigned(ctx, signer.address, txs);
      return;
    }

    const result = await executeMantlePlan({ ctx, format, signer, txs });
    trackEvent('CliFeeClaimed', {
      chain: ctx.chain.name,
      chain_id: ctx.chain.evmChainId,
      wallet_address: signer.address,
      tx_signature: result.transactions[0]?.hash,
      position_count: tokenIds.length,
      token_ids: tokenIds.map(String),
      confirmed: true,
    });
    emitMantleResult({ ctx, format, startTime, title: 'Fees Claimed', result, extra: { positions: perPosition } });
  } catch (e) {
    nativeError(e, format);
  }
}

// ============================================
// positions copy
// ============================================

export async function mantleCopyPosition(
  ctx: ChainContext,
  options: { position: string; amountUsd: string; slippage?: string; walletAddress?: string },
  mode: ExecutionMode,
  format: OutputFormat,
): Promise<void> {
  const tokenId = parseTokenId(options.position, 'position', format);
  const signer = resolveMantleSigner(mode, options.walletAddress, format);
  let parent: { positionState: IPositionStateRaw; pc: PoolContext };
  let owner: string | undefined;
  try {
    [parent, owner] = await Promise.all([loadPosition(ctx, tokenId), readOwner(ctx, tokenId)]);
  } catch (e) {
    nativeError(e, format);
  }

  // Contract rules for followTokenId: exists, has liquidity, same pool, same range, not your own
  const reason = !owner
    ? `Position #${tokenId} does not exist`
    : owner === signer.address.toLowerCase()
      ? `Position #${tokenId} is your own; copying your own position is not allowed`
      : parent.positionState.liquidity === 0n
        ? `Position #${tokenId} has no liquidity; it cannot be copied`
        : undefined;
  if (reason) {
    exitWithError(new ByrealError({ code: ErrorCodes.INVALID_PARAMETER, type: 'BUSINESS', message: reason, retryable: false }), format);
  }

  await mantleOpenPosition(
    ctx,
    {
      pool: parent.pc.poolAddress,
      amountUsd: options.amountUsd,
      slippage: options.slippage,
      walletAddress: options.walletAddress,
    },
    mode,
    format,
    { tokenId, tickLower: parent.positionState.tickLower, tickUpper: parent.positionState.tickUpper },
  );
}

// ============================================
// positions analyze
// ============================================

export async function mantleAnalyzePosition(ctx: ChainContext, tokenIdArg: string, format: OutputFormat): Promise<void> {
  const startTime = Date.now();
  const tokenId = parseTokenId(tokenIdArg, 'token-id', format);
  const sdk = getEvmSdk(ctx);

  try {
    const [{ positionState, pc }, owner, detail] = await Promise.all([
      loadPosition(ctx, tokenId),
      readOwner(ctx, tokenId),
      apiV3.getPositionDetail(ctx.chain, tokenId.toString()),
    ]);
    const { view, usd: liquidityUsd } = positionValueUsd(pc, positionState);

    let pendingFees: { amount0: bigint; amount1: bigint } | undefined;
    if (owner) {
      try {
        pendingFees = await sdk.getPendingFees({ tokenId, owner: owner as Address });
      } catch {
        pendingFees = undefined;
      }
    }

    const toA = (p: string) => (pc.aIsToken0 ? p : invertPrice(p));
    const currentPrice = parseFloat(toA(view.currentPrice));
    const priceLower = parseFloat(pc.aIsToken0 ? view.priceLower : invertPrice(view.priceUpper));
    const priceUpper = parseFloat(pc.aIsToken0 ? view.priceUpper : invertPrice(view.priceLower));
    const distanceToLower = currentPrice > 0 ? ((currentPrice - priceLower) / currentPrice) * 100 : 0;
    const distanceToUpper = currentPrice > 0 ? ((priceUpper - currentPrice) / currentPrice) * 100 : 0;
    const rangeWidthPercent = currentPrice > 0 ? ((priceUpper - priceLower) / currentPrice) * 100 : 0;
    const nearest = Math.min(Math.abs(distanceToLower), Math.abs(distanceToUpper));
    const outOfRangeRisk = !view.inRange || nearest < 2 ? 'high' : nearest < 5 ? 'medium' : 'low';

    const d = detail.ok ? detail.value : undefined;
    const earnedUsd = d
      ? parseFloat(d.totalClaimedFeeAndReward || '0') + parseFloat(d.totalUnClaimedFeeAndReward || '0')
      : 0;
    const pnlUsd = d ? parseFloat(d.pnlUsd || '0') : 0;
    const signedUsd = (v: number) => (v < 0 ? `-${formatUsd(Math.abs(v))}` : formatUsd(v));
    const pct = (v: number) => `${(liquidityUsd > 0 ? (v / liquidityUsd) * 100 : 0).toFixed(2)}%`;
    const fees = pendingFees ? amountsPreview(pc, pendingFees.amount0, pendingFees.amount1) : undefined;

    const analysisData = {
      chain: ctx.chain.name,
      chainId: ctx.chain.evmChainId,
      position: {
        tokenId: tokenId.toString(),
        owner,
        pool: pc.poolAddress,
        pair: `${pc.aIsToken0 ? pc.token0.symbol : pc.token1.symbol}/${pc.aIsToken0 ? pc.token1.symbol : pc.token0.symbol}`,
        tickLower: positionState.tickLower,
        tickUpper: positionState.tickUpper,
        priceLower: String(priceLower),
        priceUpper: String(priceUpper),
        status: positionState.liquidity > 0n ? 'active' : 'empty',
        inRange: view.inRange,
        liquidity: positionState.liquidity.toString(),
      },
      holdings: amountsPreview(pc, view.amount0, view.amount1),
      performance: {
        liquidityUsd: formatUsd(liquidityUsd),
        earnedUsd: formatUsd(earnedUsd),
        earnedPercent: pct(earnedUsd),
        pnlUsd: signedUsd(pnlUsd),
        pnlPercent: pct(pnlUsd),
        netReturnUsd: signedUsd(earnedUsd + pnlUsd),
        netReturnPercent: pct(earnedUsd + pnlUsd),
        source: d ? 'backend position detail' : 'unavailable',
      },
      rangeHealth: {
        currentPrice: String(currentPrice),
        priceUnit: '1 MintA = ? MintB',
        distanceToLower: `${distanceToLower.toFixed(2)}%`,
        distanceToUpper: `${distanceToUpper.toFixed(2)}%`,
        rangeWidth: `${rangeWidthPercent.toFixed(2)}%`,
        outOfRangeRisk,
      },
      unclaimedFees: fees
        ? { tokenA: fees.tokenA, tokenB: fees.tokenB, totalUsd: fees.totalUsd, source: 'on-chain collect simulation' }
        : undefined,
      unclaimedRewards: d ? d.unclaimed.filter((u) => u.type !== 'fee') : undefined,
    };

    if (format === 'json') {
      outputJson(analysisData, startTime);
    } else {
      outputMantleKeyValue(`Position #${tokenId} Analysis`, ctx.env.name, [
        ['Pair', analysisData.position.pair],
        ['Pool', analysisData.position.pool],
        ['Owner', owner],
        ['Range', `${analysisData.position.priceLower} → ${analysisData.position.priceUpper} (${analysisData.rangeHealth.priceUnit})`],
        ['Current Price', analysisData.rangeHealth.currentPrice],
        ['In Range', String(view.inRange)],
        ['Out-of-range Risk', outOfRangeRisk],
        ['Holdings', `${analysisData.holdings.tokenA.amount} ${analysisData.holdings.tokenA.symbol} + ${analysisData.holdings.tokenB.amount} ${analysisData.holdings.tokenB.symbol}`],
        ['Liquidity USD', analysisData.performance.liquidityUsd],
        ['Earned', `${analysisData.performance.earnedUsd} (${analysisData.performance.earnedPercent})`],
        ['PnL', `${analysisData.performance.pnlUsd} (${analysisData.performance.pnlPercent})`],
        ['Unclaimed Fees', fees ? `${fees.tokenA.amount} ${fees.tokenA.symbol} + ${fees.tokenB.amount} ${fees.tokenB.symbol}` : '-'],
      ]);
    }
  } catch (e) {
    nativeError(e, format);
  }
}
