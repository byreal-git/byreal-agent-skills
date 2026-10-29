/**
 * Mantle pools analyze
 *
 * Same output shape as the Solana analysis (so the table formatter is
 * shared); range APRs come from the EVM SDK (getTicksByPercentRange +
 * estimateApr) instead of the Solana calculateRangeAprs.
 */

import { Decimal } from 'decimal.js';
import type { Address } from 'viem';
import {
  estimateApr,
  getTicksByPercentRange,
  tickToPrice,
  type ITokenInfo,
} from '@byreal-io/byreal-evm-clmm-sdk';
import type { ChainContext } from '../../../core/chain.js';
import type { OutputFormat } from '../../../core/types.js';
import { apiV3 } from '../../../api/v3.js';
import { resolveEvmAddress } from '../../../auth/evm-key.js';
import { getEvmSdk } from '../../../evm/client.js';
import { toEvmError } from '../../../evm/errors.js';
import { resolveTokenMeta, getTokenList, readBalances, NATIVE_TOKEN_ADDRESS } from '../../../evm/tokens.js';
import { exitWithError } from '../../chain.js';
import { outputJson, outputPoolAnalysisTable } from '../../output/formatters.js';
import { outputMantleHeader } from '../../output/mantle-formatters.js';

const CATEGORY_LABELS: Record<number, string> = { 1: 'stable', 2: 'xStocks', 4: 'launchpad', 16: 'normal', 128: 'normal' };

type Level = 'low' | 'medium' | 'high';

function tvlRisk(tvl: number): Level {
  if (tvl > 1_000_000) return 'low';
  if (tvl >= 100_000) return 'medium';
  return 'high';
}

function volatilityRisk(dayRangePercent: number): Level {
  const abs = Math.abs(dayRangePercent);
  if (abs < 5) return 'low';
  if (abs <= 15) return 'medium';
  return 'high';
}

function inRangeLikelihood(rangeWidthPercent: number, dayRangePercent: number): Level {
  if (dayRangePercent <= 0) return 'high';
  if (rangeWidthPercent > 3 * dayRangePercent) return 'high';
  if (rangeWidthPercent > 1.5 * dayRangePercent) return 'medium';
  return 'low';
}

const trim = (n: number | string) => new Decimal(n).toSignificantDigits(8).toString();

async function walletUsd(ctx: ChainContext): Promise<{ address: string; totalUsd: number } | undefined> {
  const addr = resolveEvmAddress();
  if (!addr.ok) return undefined;
  try {
    const list = await getTokenList(ctx);
    const tokens = [...list.keys()];
    const balances = await readBalances(ctx, addr.value.address, [NATIVE_TOKEN_ADDRESS, ...tokens]);
    const prices = await apiV3.getTokenPrices([...balances.keys()]);
    let total = 0;
    for (const [token, raw] of balances) {
      const meta = token === NATIVE_TOKEN_ADDRESS ? { decimals: 18 } : list.get(token);
      const price = prices.ok ? prices.value[token] ?? 0 : 0;
      if (meta && raw > 0n && price > 0) total += new Decimal(raw.toString()).div(new Decimal(10).pow(meta.decimals)).mul(price).toNumber();
    }
    return { address: addr.value.address, totalUsd: total };
  } catch {
    return undefined;
  }
}

export async function mantlePoolAnalyze(
  ctx: ChainContext,
  poolId: string,
  options: { amount?: string; ranges: string },
  format: OutputFormat,
): Promise<void> {
  const startTime = Date.now();
  const rangePercents = options.ranges.split(',').map((s) => parseInt(s.trim(), 10)).filter((n) => !isNaN(n) && n > 0);
  const investAmount = options.amount ? parseFloat(options.amount) : 1000;

  try {
    const wallet = options.amount ? undefined : await walletUsd(ctx);
    const apiResult = await apiV3.getPoolInfo(ctx.chain, poolId);
    if (!apiResult.ok) exitWithError(apiResult.error, format);
    const pool = apiResult.value.pool;

    const sdk = getEvmSdk(ctx);
    const poolState = await sdk.getRawPoolInfoByPoolAddress(poolId.toLowerCase() as Address);
    const meta = await resolveTokenMeta(ctx, [poolState.token0, poolState.token1]);
    const m0 = meta.get(poolState.token0.toLowerCase())!;
    const m1 = meta.get(poolState.token1.toLowerCase())!;
    const chainId = ctx.chain.evmChainId!;
    const token0: ITokenInfo = { chainId, address: poolState.token0, decimals: m0.decimals, symbol: m0.symbol };
    const token1: ITokenInfo = { chainId, address: poolState.token1, decimals: m1.decimals, symbol: m1.symbol };
    const prices = await apiV3.getTokenPrices([token0.address, token1.address]);
    const price0 = (prices.ok ? prices.value[token0.address.toLowerCase()] : 0) || m0.priceUsd || 0;
    const price1 = (prices.ok ? prices.value[token1.address.toLowerCase()] : 0) || m1.priceUsd || 0;

    // Prices are reported as "1 MintA = ? MintB" like the Solana output
    const aIsToken0 = pool.token_a.mint.toLowerCase() === token0.address.toLowerCase();
    const priceAt = (tick: number) => {
      const p = tickToPrice({ tick, token0, token1 });
      return aIsToken0 ? p : new Decimal(1).div(p).toString();
    };
    const currentPrice = parseFloat(priceAt(poolState.tick));

    const feeRate = pool.fee_rate_bps / 10000;
    const fee24h = pool.volume_24h_usd * feeRate;
    const fee7d = pool.fee_7d_usd || 0;
    const volume7d = feeRate > 0 && fee7d > 0 ? fee7d / feeRate : pool.volume_7d_usd;
    const feeApr24h = pool.tvl_usd > 0 ? (fee24h / pool.tvl_usd) * 365 * 100 : 0;
    const volumeToTvl = pool.tvl_usd > 0 ? pool.volume_24h_usd / pool.tvl_usd : 0;

    // dayPriceRange is the pool price (MintB per MintA)
    const dayLow = pool.price_range_24h.low;
    const dayHigh = pool.price_range_24h.high;
    const dayRangePercent = currentPrice > 0 ? ((dayHigh - dayLow) / currentPrice) * 100 : 0;
    const totalRewardApr = pool.reward_apr;

    const rangeAnalysis = rangePercents.map((pct) => {
      const { tickLower, tickUpper } = getTicksByPercentRange({
        currentTick: poolState.tick,
        tickSpacing: poolState.tickSpacing,
        lowerPercent: Math.min(pct, 99),
        upperPercent: pct,
      });
      const pLower = priceAt(aIsToken0 ? tickLower : tickUpper);
      const pUpper = priceAt(aIsToken0 ? tickUpper : tickLower);
      let feeApr = 0;
      try {
        feeApr = estimateApr({
          fee24hUsdValue: fee24h,
          token0PriceUsd: price0,
          token1PriceUsd: price1,
          tickLower,
          tickUpper,
          poolState,
          token0,
          token1,
          positionUsdValue: investAmount,
        });
      } catch {
        feeApr = 0;
      }
      const likelihood = inRangeLikelihood(pct * 2, dayRangePercent);
      return {
        rangePercent: pct,
        priceLower: trim(pLower),
        priceUpper: trim(pUpper),
        tickLower,
        tickUpper,
        estimatedFeeApr: `${feeApr.toFixed(1)}%`,
        estimatedTotalApr: `${(feeApr + totalRewardApr).toFixed(1)}%`,
        inRangeLikelihood: likelihood,
        rebalanceFrequency: likelihood === 'high' ? 'low' : likelihood === 'medium' ? 'medium' : 'high',
        _feeApr: feeApr,
      };
    });

    const summary: string[] = [];
    const tvl = pool.tvl_usd;
    if (tvl >= 1_000_000) summary.push(`Pool has healthy TVL ($${(tvl / 1_000_000).toFixed(1)}M)`);
    else if (tvl >= 100_000) summary.push(`Pool has moderate TVL ($${(tvl / 1_000).toFixed(0)}K)`);
    else summary.push(`Pool has low TVL ($${tvl.toFixed(0)}) — higher slippage risk`);
    if (dayRangePercent < 2) summary.push(`Day price range ${dayRangePercent.toFixed(2)}% — low IL risk`);
    else if (dayRangePercent < 10) summary.push(`Day price range ${dayRangePercent.toFixed(2)}% — moderate IL risk`);
    else summary.push(`Day price range ${dayRangePercent.toFixed(2)}% — high IL risk`);

    const projectionRange = rangePercents.includes(10) ? 10 : rangePercents[Math.floor(rangePercents.length / 2)];
    const projection = rangeAnalysis.find((r) => r.rangePercent === projectionRange);
    const projectionApr = (projection?._feeApr ?? 0) + totalRewardApr;
    const dailyFee = (projectionApr / 100 / 365) * investAmount;

    const analysisData = {
      chain: ctx.chain.name,
      chainId: ctx.chain.evmChainId,
      pool: {
        address: pool.id,
        pair: pool.pair,
        category: CATEGORY_LABELS[pool.category ?? -1] || `category-${pool.category ?? 'unknown'}`,
        currentPrice: trim(currentPrice),
        priceUnit: '1 MintA = ? MintB',
        feeRate: `${(feeRate * 100).toFixed(2)}%`,
        tickSpacing: poolState.tickSpacing,
        currentTick: poolState.tick,
      },
      metrics: {
        tvl: pool.tvl_usd.toFixed(2),
        volume24h: pool.volume_24h_usd.toFixed(2),
        volume7d: volume7d.toFixed(2),
        fee24h: fee24h.toFixed(2),
        fee7d: fee7d.toFixed(2),
        feeApr24h: `${feeApr24h.toFixed(2)}%`,
        rewardApr: totalRewardApr > 0 ? `${totalRewardApr.toFixed(2)}%` : undefined,
        totalApr: `${(feeApr24h + totalRewardApr).toFixed(2)}%`,
        volumeToTvl: volumeToTvl.toFixed(2),
      },
      volatility: {
        dayPriceRange: { low: trim(dayLow || 0), high: trim(dayHigh || 0) },
        dayPriceRangePercent: `${dayRangePercent.toFixed(2)}%`,
      },
      rewards: (pool.rewards || []).length > 0
        ? pool.rewards!.map((r) => ({
            token: r.symbol || r.mint,
            apr: `${r.apr.toFixed(2)}%`,
            dailyAmount: r.daily_amount || '-',
            dailyAmountUsd: r.daily_amount_usd > 0 ? `$${r.daily_amount_usd.toFixed(2)}` : '-',
            endTime: r.endTime > 0 ? new Date(r.endTime * 1000).toISOString().slice(0, 10) : 'Ongoing',
          }))
        : undefined,
      rangeAnalysis: rangeAnalysis.map(({ _feeApr: _unused, ...r }) => r),
      riskFactors: {
        tvlRisk: tvlRisk(pool.tvl_usd),
        volatilityRisk: volatilityRisk(dayRangePercent),
        summary,
      },
      wallet: wallet
        ? {
            address: wallet.address,
            balanceUsd: parseFloat(wallet.totalUsd.toFixed(2)),
            ...(wallet.totalUsd < 10 ? { warning: `Wallet balance is $${wallet.totalUsd.toFixed(2)}, below $10. Consider depositing more funds before opening a position.` } : {}),
          }
        : undefined,
      investmentProjection: {
        amountUsd: parseFloat(investAmount.toFixed(2)),
        rangePercent: projectionRange,
        priceLower: projection?.priceLower,
        priceUpper: projection?.priceUpper,
        dailyFeeEstimate: dailyFee.toFixed(2),
        weeklyFeeEstimate: (dailyFee * 7).toFixed(2),
        monthlyFeeEstimate: (dailyFee * 30).toFixed(2),
        note: 'Based on current 24h volume/fees. Actual returns vary.',
      },
    };

    if (format === 'json') {
      outputJson(analysisData, startTime);
    } else {
      outputMantleHeader('Pool Analysis', ctx.env.name);
      outputPoolAnalysisTable(analysisData);
    }
  } catch (e) {
    exitWithError(toEvmError(e), format);
  }
}
