/**
 * Mantle read-only command handlers (pools / tokens / overview / positions)
 *
 * Backed by the v3 multi-chain API. Output keeps the Solana shapes and adds
 * `chain` / `chainId`; positions are identified by tokenId.
 */

import chalk from 'chalk';
import type { Address } from 'viem';
import { tickToPrice } from '@byreal-io/byreal-evm-clmm-sdk';
import { apiV3, type EvmPositionItem } from '../../../api/v3.js';
import type { ChainContext } from '../../../core/chain.js';
import type { KlineInterval, OutputFormat } from '../../../core/types.js';
import { resolveEvmAddress } from '../../../auth/evm-key.js';
import {
  output,
  outputPoolsTable,
  outputPoolDetail,
  outputKlineChart,
  outputTokensTable,
  formatUsd,
} from '../../output/formatters.js';
import {
  outputMantleHeader,
  outputMantlePositionsTable,
  outputMantleTopPositionsTable,
  outputMantleOverviewTable,
  type MantleOverview,
  type MantleTopPositionRow,
} from '../../output/mantle-formatters.js';
import { exitWithError } from '../../chain.js';

// ============================================
// pools list / info / klines
// ============================================

export async function mantlePoolsList(
  ctx: ChainContext,
  options: { sortField?: string; sortType?: string; page?: string; pageSize?: string; category?: string },
  format: OutputFormat,
  defaultPageSize: number,
): Promise<void> {
  const startTime = Date.now();
  const result = await apiV3.listPools(ctx.chain, {
    sortField: options.sortField,
    sortType: options.sortType,
    page: options.page ? parseInt(options.page, 10) : 1,
    pageSize: options.pageSize ? parseInt(options.pageSize, 10) : defaultPageSize,
    category: options.category,
  });
  if (!result.ok) exitWithError(result.error, format);

  const { pools, total, page, pageSize } = result.value;
  output(
    { chain: ctx.chain.name, chainId: ctx.chain.apiChainId, pools, total, page, pageSize },
    format,
    (data) => {
      outputMantleHeader('Pools', ctx.env.name);
      outputPoolsTable(data.pools, data.total);
    },
    startTime,
  );
}

export async function mantlePoolInfo(ctx: ChainContext, poolId: string, format: OutputFormat): Promise<void> {
  const startTime = Date.now();
  const result = await apiV3.getPoolInfo(ctx.chain, poolId);
  if (!result.ok) exitWithError(result.error, format);

  const { pool, rpcState } = result.value;
  const data = {
    ...pool,
    tick_spacing: rpcState?.tickSpacing,
    current_tick: rpcState?.tick,
  };
  output(
    data,
    format,
    (d) => {
      outputMantleHeader('Pool', ctx.env.name);
      outputPoolDetail(d);
    },
    startTime,
  );
}

const INTERVAL_SECONDS: Record<string, number> = {
  '1m': 60,
  '3m': 180,
  '5m': 300,
  '15m': 900,
  '30m': 1800,
  '1h': 3600,
  '4h': 14400,
  '12h': 43200,
  '1d': 86400,
};

export async function mantlePoolKlines(
  ctx: ChainContext,
  poolId: string,
  options: { token?: string; interval: string; start?: string; end?: string },
  format: OutputFormat,
): Promise<void> {
  const startTime = Date.now();

  let tokenAddress = options.token;
  if (!tokenAddress) {
    const poolResult = await apiV3.getPoolInfo(ctx.chain, poolId);
    if (!poolResult.ok) exitWithError(poolResult.error, format);
    tokenAddress = poolResult.value.pool.token_a.mint;
  }

  const endTime = options.end ? parseInt(options.end, 10) : Math.floor(Date.now() / 1000);
  const intervalSec = INTERVAL_SECONDS[options.interval] || 3600;
  const klineStartTime = options.start ? parseInt(options.start, 10) : endTime - intervalSec * 60;

  const result = await apiV3.getKlines(ctx.chain, {
    poolAddress: poolId,
    tokenAddress,
    klineType: options.interval as KlineInterval,
    startTime: klineStartTime,
    endTime,
  });
  if (!result.ok) exitWithError(result.error, format);

  output(
    { chain: ctx.chain.name, chainId: ctx.chain.apiChainId, klines: result.value, pool_id: poolId.toLowerCase(), token: tokenAddress.toLowerCase() },
    format,
    (data) => outputKlineChart(data.klines, data.pool_id, data.token),
    startTime,
  );
}

// ============================================
// tokens list
// ============================================

export async function mantleTokensList(
  ctx: ChainContext,
  options: { search?: string; sortField?: string; sort?: string; page?: string; pageSize?: string; category?: string },
  format: OutputFormat,
  defaultPageSize: number,
): Promise<void> {
  const startTime = Date.now();
  const result = await apiV3.listTokens(ctx.chain, {
    searchKey: options.search?.toLowerCase(),
    sortField: options.sortField,
    sort: options.sort,
    page: options.page ? parseInt(options.page, 10) : 1,
    pageSize: options.pageSize ? parseInt(options.pageSize, 10) : defaultPageSize,
    category: options.category,
  });
  if (!result.ok) exitWithError(result.error, format);

  const { getWrappedNativeAddress, NATIVE_TOKEN_ADDRESS } = await import('../../../evm/tokens.js');
  const wrapped = getWrappedNativeAddress(ctx);
  // Backend symbols: WMNT is "MNT", native is "XMNT" — relabel to avoid gas-token confusion
  const tokens = result.value.tokens.map((t) => {
    const mint = t.mint.toLowerCase();
    if (mint === wrapped) return { ...t, symbol: 'WMNT', is_native: false };
    if (mint === NATIVE_TOKEN_ADDRESS) return { ...t, symbol: 'MNT', name: 'Mantle (native gas token)', is_native: true };
    return { ...t, is_native: false };
  });

  const { total, page, pageSize } = result.value;
  output(
    { chain: ctx.chain.name, chainId: ctx.chain.apiChainId, tokens, total, page, pageSize },
    format,
    (data) => {
      outputMantleHeader('Tokens', ctx.env.name);
      outputTokensTable(data.tokens, data.total);
    },
    startTime,
  );
}

// ============================================
// overview
// ============================================

/** v3 overview has no chain filter: aggregate Mantle from its pool list */
export async function mantleOverview(ctx: ChainContext, format: OutputFormat): Promise<void> {
  const startTime = Date.now();
  let tvl = 0;
  let volume = 0;
  let fees = 0;
  let total = 0;
  let seen = 0;
  for (let page = 1; page <= 20; page++) {
    const result = await apiV3.listPools(ctx.chain, { page, pageSize: 100 });
    if (!result.ok) exitWithError(result.error, format);
    total = result.value.total;
    for (const p of result.value.pools) {
      tvl += p.tvl_usd;
      volume += p.volume_24h_usd;
      fees += p.fee_24h_usd;
    }
    seen += result.value.pools.length;
    if (seen >= total || result.value.pools.length < 100) break;
  }

  const overview: MantleOverview = {
    chain: ctx.chain.name,
    chainId: ctx.chain.apiChainId,
    tvl,
    volume_24h_usd: volume,
    fee_24h_usd: fees,
    pools_count: total,
    tvl_change_24h: null,
    volume_change_24h: null,
    volume_all: null,
    fee_change_24h: null,
    fee_all: null,
    note: 'Aggregated from Mantle pools; 24h changes and all-time totals are not available per chain yet',
  };
  output(overview, format, (d) => outputMantleOverviewTable(d, ctx.env.name), startTime);
}

// ============================================
// positions list / top-positions
// ============================================

function withDisplay(p: EvmPositionItem) {
  const usd = (raw?: string) => (raw ? formatUsd(parseFloat(raw)) : '$0.00');
  const pnl = p.pnlUsd ? parseFloat(p.pnlUsd) : 0;
  return {
    ...p,
    liquidityUsdDisplay: usd(p.liquidityUsd),
    earnedUsdDisplay: usd(p.earnedUsd),
    pnlUsdDisplay: pnl < 0 ? `-${formatUsd(Math.abs(pnl))}` : formatUsd(pnl),
    bonusUsdDisplay: usd(p.bonusUsd),
  };
}

export async function mantlePositionsList(
  ctx: ChainContext,
  options: { user?: string; page: string; pageSize: string; sortField?: string; sortType?: string; pool?: string; status?: string },
  format: OutputFormat,
): Promise<void> {
  const startTime = Date.now();

  let owner = options.user;
  if (!owner) {
    const addr = resolveEvmAddress();
    if (!addr.ok) exitWithError(addr.error, format);
    owner = addr.value.address;
  }
  if (options.user && format !== 'json') {
    console.log(chalk.gray(`\n  Positions for: ${owner.toLowerCase()}\n`));
  }

  const result = await apiV3.listPositions(ctx.chain, {
    owner,
    page: parseInt(options.page, 10),
    pageSize: parseInt(options.pageSize, 10),
    sortField: options.sortField,
    sortType: options.sortType,
    poolAddress: options.pool,
    status: options.status !== undefined ? parseInt(options.status, 10) : 0,
  });
  if (!result.ok) exitWithError(result.error, format);

  const { positions, total } = result.value;
  if (format === 'json') {
    output(
      { chain: ctx.chain.name, chainId: ctx.chain.apiChainId, owner: owner.toLowerCase(), positions: positions.map(withDisplay), total },
      format,
      () => undefined,
      startTime,
    );
  } else {
    outputMantleHeader('Positions', ctx.env.name);
    outputMantlePositionsTable(positions, total);
  }
}

export async function mantleTopPositions(
  ctx: ChainContext,
  options: { pool: string; page: string; pageSize: string; sortField?: string; sortType?: string; status: string },
  format: OutputFormat,
): Promise<void> {
  const startTime = Date.now();
  const result = await apiV3.listTopPositions(ctx.chain, {
    poolAddress: options.pool,
    page: parseInt(options.page, 10),
    pageSize: parseInt(options.pageSize, 10),
    sortField: options.sortField,
    sortType: options.sortType,
    status: parseInt(options.status, 10),
  });
  if (!result.ok) exitWithError(result.error, format);

  // In-range + price range from the backend's pool snapshot (no RPC needed)
  const rows: MantleTopPositionRow[] = result.value.positions.map((pos) => {
    const pool = result.value.poolMap[pos.poolAddress];
    const tick = pool?.poolRpcState?.tick;
    const a = pool?.mintA;
    const b = pool?.mintB;
    const row: MantleTopPositionRow = { ...pos };
    if (typeof tick === 'number') row.inRange = tick >= pos.tickLower && tick < pos.tickUpper;
    if (a?.address && b?.address && a.decimals !== undefined && b.decimals !== undefined) {
      try {
        const token0 = { chainId: ctx.chain.evmChainId!, address: a.address as Address, decimals: a.decimals, symbol: a.symbol || 'A' };
        const token1 = { chainId: ctx.chain.evmChainId!, address: b.address as Address, decimals: b.decimals, symbol: b.symbol || 'B' };
        row.priceLower = tickToPrice({ tick: pos.tickLower, token0, token1 });
        row.priceUpper = tickToPrice({ tick: pos.tickUpper, token0, token1 });
      } catch {
        // Non-critical enrichment
      }
    }
    return row;
  });

  if (format === 'json') {
    output(
      {
        chain: ctx.chain.name,
        chainId: ctx.chain.apiChainId,
        positions: rows,
        total: result.value.total,
        page: result.value.page,
        pageSize: result.value.pageSize,
      },
      format,
      () => undefined,
      startTime,
    );
  } else {
    outputMantleHeader('Top Positions', ctx.env.name);
    outputMantleTopPositionsTable(rows, result.value.total);
  }
}
