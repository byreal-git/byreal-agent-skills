/**
 * v3 multi-chain API (Mantle path)
 *
 * Reuses the v2 transforms so Mantle pools / tokens / klines come out in the
 * same shape as Solana, with `chain` / `chainId` added. Smooths over v3
 * quirks in one place:
 * - chain param: `chainId` on lists, `chain` on details / kline, `owners[{chain}]` on POST
 * - EVM addresses are stored lower-case by the backend (inputs are lower-cased)
 * - positions are identified by tokenId (`positionAddress`), `nftMintAddress` is empty
 * - pool `openTime` is seconds on v3 (v2 transform assumes ms)
 */

import { apiClient } from './client.js';
import { API_V3_ENDPOINTS } from '../core/constants.js';
import { apiError, poolNotFoundError } from '../core/errors.js';
import type { ByrealError } from '../core/errors.js';
import type { ChainSpec } from '../core/chain.js';
import type {
  Pool,
  PoolDetail,
  Token,
  Kline,
  KlineInterval,
  Result,
} from '../core/types.js';
import {
  transformPool,
  transformToken,
  transformKline,
  unwrapRouter,
  type ApiResponse,
  type PaginatedResult,
  type ApiSimplePoolInfo,
  type ApiMintItem,
  type ApiKlineData,
  type RouterEnvelope,
} from './endpoints.js';

// ============================================
// Shared
// ============================================

export interface ChainTag {
  chain: string;
  chainId: number;
}

function chainTag(chain: ChainSpec): ChainTag {
  return { chain: chain.name, chainId: chain.apiChainId };
}

/** EVM addresses are compared / sent lower-case (backend storage format) */
export function normalizeAddress(chain: ChainSpec, address: string): string {
  return chain.family === 'evm' ? address.toLowerCase() : address;
}

function toIsoTime(openTime: number | undefined): string {
  if (!openTime) return '';
  const ms = openTime < 1e12 ? openTime * 1000 : openTime;
  return new Date(ms).toISOString();
}

/** v3 can fail with outer retCode 0 and the error in result.ret_code / success=false */
function businessError<T>(result: { ok: true; value: ApiResponse<T> }): ByrealError | null {
  const { retCode, retMsg } = result.value;
  if (typeof retCode === 'number' && retCode !== 0) {
    return apiError(`${retMsg || 'API error'} (code=${retCode})`, retCode);
  }
  const inner = result.value.result;
  if (inner && (inner.success === false || (typeof inner.ret_code === 'number' && inner.ret_code !== 0))) {
    return apiError(`${inner.ret_msg || 'API error'} (code=${inner.ret_code})`, inner.ret_code);
  }
  return null;
}

// ============================================
// Pools
// ============================================

export interface ChainPool extends Pool, ChainTag {}
export interface ChainPoolDetail extends PoolDetail, ChainTag {}

export interface PoolRpcState {
  sqrtPriceX96: string;
  tick: number;
  tickSpacing: number;
  liquidity: string;
  mintDecimalsA: number;
  mintDecimalsB: number;
}

interface ApiV3PoolInfo extends ApiSimplePoolInfo {
  rpcState?: PoolRpcState;
}

function toChainPool(chain: ChainSpec, apiPool: ApiSimplePoolInfo): ChainPool {
  const pool = transformPool(apiPool);
  // transformPool prices token_a from baseMint, which is mintB when displayReversed;
  // take each side's own price on this path
  const priceA = parseFloat(apiPool.mintA?.price || '0');
  const priceB = parseFloat(apiPool.mintB?.price || '0');
  return {
    ...pool,
    token_a: { ...pool.token_a, price_usd: priceA },
    token_b: { ...pool.token_b, price_usd: priceB },
    created_at: toIsoTime(apiPool.openTime),
    ...chainTag(chain),
  };
}

export async function listPoolsV3(
  chain: ChainSpec,
  params: {
    page?: number;
    pageSize?: number;
    sortField?: string;
    sortType?: string;
    category?: string;
    poolAddress?: string;
  } = {},
): Promise<Result<{ pools: ChainPool[]; total: number; page: number; pageSize: number }, ByrealError>> {
  const page = params.page || 1;
  const pageSize = params.pageSize || 20;

  const result = await apiClient.get<ApiResponse<PaginatedResult<ApiSimplePoolInfo>>>(API_V3_ENDPOINTS.POOLS_LIST, {
    chainId: chain.apiChainId,
    page,
    pageSize,
    sortField: params.sortField || 'tvl',
    sortType: params.sortType || 'desc',
    category: params.category,
    poolAddress: params.poolAddress ? normalizeAddress(chain, params.poolAddress) : undefined,
  });
  if (!result.ok) return result;
  const bizErr = businessError(result);
  if (bizErr) return { ok: false, error: bizErr };

  const data = result.value.result?.data;
  if (!data) return { ok: true, value: { pools: [], total: 0, page, pageSize } };

  return {
    ok: true,
    value: {
      pools: (data.records || []).map((p) => toChainPool(chain, p)),
      total: data.total,
      page: data.pageNum,
      pageSize: data.pageSize,
    },
  };
}

export async function getPoolInfoV3(
  chain: ChainSpec,
  poolAddress: string,
): Promise<Result<{ pool: ChainPoolDetail; rpcState?: PoolRpcState }, ByrealError>> {
  const result = await apiClient.get<ApiResponse<ApiV3PoolInfo>>(API_V3_ENDPOINTS.POOL_DETAILS, {
    poolAddress: normalizeAddress(chain, poolAddress),
    chain: chain.apiChainId,
  });
  if (!result.ok) return result;
  const bizErr = businessError(result);
  if (bizErr) return { ok: false, error: bizErr };

  const poolData = result.value.result?.data;
  if (!poolData) return { ok: false, error: poolNotFoundError(poolAddress) };

  const pool: ChainPoolDetail = {
    ...toChainPool(chain, poolData),
    price_range_24h: {
      low: parseFloat(poolData.dayPriceRange?.lowPrice || '0'),
      high: parseFloat(poolData.dayPriceRange?.highPrice || '0'),
    },
    price_change_1h: parseFloat(poolData.priceChange1h || '0') * 100,
    price_change_24h: parseFloat(poolData.priceChange1d || '0') * 100,
    price_change_7d: parseFloat(poolData.priceChange7d || '0') * 100,
    fee_7d_usd: parseFloat(poolData.feeUsd7d || '0'),
    category: poolData.category,
  };
  return { ok: true, value: { pool, rpcState: poolData.rpcState } };
}

export async function getKlinesV3(
  chain: ChainSpec,
  params: { poolAddress: string; tokenAddress: string; klineType: KlineInterval; startTime: number; endTime: number },
): Promise<Result<Kline[], ByrealError>> {
  const result = await apiClient.get<ApiResponse<ApiKlineData[]>>(API_V3_ENDPOINTS.POOL_KLINES, {
    poolAddress: normalizeAddress(chain, params.poolAddress),
    tokenAddress: normalizeAddress(chain, params.tokenAddress),
    klineType: params.klineType,
    startTime: params.startTime,
    endTime: params.endTime,
    chain: chain.apiChainId,
  });
  if (!result.ok) return result;
  const bizErr = businessError(result);
  if (bizErr) return { ok: false, error: bizErr };

  const data = result.value.result?.data;
  return { ok: true, value: (data || []).map(transformKline) };
}

// ============================================
// Tokens
// ============================================

export interface ChainToken extends Token, ChainTag {}

export async function listTokensV3(
  chain: ChainSpec,
  params: { page?: number; pageSize?: number; sortField?: string; sort?: string; searchKey?: string; category?: string } = {},
): Promise<Result<{ tokens: ChainToken[]; total: number; page: number; pageSize: number }, ByrealError>> {
  const page = params.page || 1;
  const pageSize = params.pageSize || 20;

  const result = await apiClient.get<ApiResponse<PaginatedResult<ApiMintItem>>>(API_V3_ENDPOINTS.TOKENS_LIST, {
    chainId: chain.apiChainId,
    page,
    pageSize,
    sortField: params.sortField || 'volumeUsd24h',
    sort: params.sort || 'desc',
    searchKey: params.searchKey,
    category: params.category,
  });
  if (!result.ok) return result;
  const bizErr = businessError(result);
  if (bizErr) return { ok: false, error: bizErr };

  const data = result.value.result?.data;
  if (!data) return { ok: true, value: { tokens: [], total: 0, page, pageSize } };

  return {
    ok: true,
    value: {
      tokens: (data.records || []).map((t) => {
        const token = transformToken(t);
        // multiplier is a Solana Token-2022 concept; v3 returns null for EVM
        if (token.multiplier == null) delete token.multiplier;
        return { ...token, ...chainTag(chain) };
      }),
      total: data.total,
      page: data.pageNum,
      pageSize: data.pageSize,
    },
  };
}

/** All tokens of a chain (paged through; EVM lists are small) */
export async function listAllTokensV3(chain: ChainSpec): Promise<Result<ChainToken[], ByrealError>> {
  const pageSize = 100;
  const all: ChainToken[] = [];
  for (let page = 1; page <= 20; page++) {
    const res = await listTokensV3(chain, { page, pageSize });
    if (!res.ok) return res;
    all.push(...res.value.tokens);
    if (all.length >= res.value.total || res.value.tokens.length < pageSize) break;
  }
  return { ok: true, value: all };
}

/** USD prices keyed by lower-case address (v3 returns lower-case keys) */
export async function getTokenPricesV3(addresses: string[]): Promise<Result<Record<string, number>, ByrealError>> {
  const unique = [...new Set(addresses.map((a) => a.toLowerCase()))];
  if (unique.length === 0) return { ok: true, value: {} };

  const result = await apiClient.get<ApiResponse<Record<string, string>>>(API_V3_ENDPOINTS.TOKEN_PRICE, {
    mints: unique.join(','),
  });
  if (!result.ok) return result;
  const bizErr = businessError(result);
  if (bizErr) return { ok: false, error: bizErr };

  const prices: Record<string, number> = {};
  for (const [mint, price] of Object.entries(result.value.result?.data || {})) {
    prices[mint.toLowerCase()] = parseFloat(price || '0');
  }
  return { ok: true, value: prices };
}

// ============================================
// Positions
// ============================================

interface ApiV3PoolMapEntry {
  mintA?: { address?: string; symbol?: string; decimals?: number; price?: string };
  mintB?: { address?: string; symbol?: string; decimals?: number; price?: string };
  feeRate?: { fixFeeRate?: string };
  poolRpcState?: PoolRpcState;
}

interface ApiV3UnclaimedItem {
  positionAddress: string;
  tokenAddress: string;
  tokenSymbol: string;
  amount: string;
  price?: string;
  /** 1 = fee, 2 = reward, 3 = bonus */
  type: number;
}

interface ApiV3PositionItem {
  poolAddress: string;
  positionAddress: string;
  upperTick: number;
  lowerTick: number;
  status: number;
  liquidity?: string;
  liquidityUsd?: string;
  earnedUsd?: string;
  earnedUsdPercent?: string;
  pnlUsd?: string;
  pnlUsdPercent?: string;
  apr?: string | null;
  bonusUsd?: string;
  copies?: number;
  positionAgeMs?: number;
  walletAddress?: string;
  totalDeposit?: string;
  totalClaimedFeesRewards?: string;
  openTime?: number;
  copyFarmer?: boolean;
  unclaimedData?: ApiV3UnclaimedItem[] | null;
}

interface ApiV3PositionPage {
  total: number;
  pageNum?: number;
  pageSize?: number;
  positions?: ApiV3PositionItem[];
  records?: ApiV3PositionItem[];
  poolMap?: Record<string, ApiV3PoolMapEntry>;
}

export interface EvmPositionItem extends ChainTag {
  /** NonfungiblePositionManager tokenId (decimal string) */
  tokenId: string;
  poolAddress: string;
  walletAddress?: string;
  tickLower: number;
  tickUpper: number;
  status: number;
  liquidity?: string;
  liquidityUsd?: string;
  earnedUsd?: string;
  earnedUsdPercent?: string;
  pnlUsd?: string;
  pnlUsdPercent?: string;
  apr?: string;
  bonusUsd?: string;
  copies?: number;
  positionAgeMs?: number;
  totalDeposit?: string;
  totalClaimedFeesRewards?: string;
  copyFarmer?: boolean;
  pair?: string;
  tokenSymbolA?: string;
  tokenSymbolB?: string;
  /** Backend-indexed unclaimed fee / reward / bonus amounts (UI units) */
  unclaimed?: Array<{ type: 'fee' | 'reward' | 'bonus'; token: string; symbol: string; amount: string; priceUsd?: number }>;
}

export interface EvmPositionPage {
  positions: EvmPositionItem[];
  total: number;
  /** Pool snapshots from poolMap (tick etc., used for in-range checks) */
  poolMap: Record<string, ApiV3PoolMapEntry>;
}

const UNCLAIMED_TYPE: Record<number, 'fee' | 'reward' | 'bonus'> = { 1: 'fee', 2: 'reward', 3: 'bonus' };

function toEvmPosition(chain: ChainSpec, item: ApiV3PositionItem, poolMap: Record<string, ApiV3PoolMapEntry>): EvmPositionItem {
  const poolInfo = poolMap[item.poolAddress];
  const symbolA = poolInfo?.mintA?.symbol || '';
  const symbolB = poolInfo?.mintB?.symbol || '';
  const unclaimed = (item.unclaimedData || []).map((u) => ({
    type: UNCLAIMED_TYPE[u.type] || 'fee',
    token: u.tokenAddress,
    symbol: u.tokenSymbol,
    amount: u.amount,
    priceUsd: u.price !== undefined ? parseFloat(u.price) : undefined,
  }));
  return {
    tokenId: item.positionAddress,
    poolAddress: item.poolAddress,
    walletAddress: item.walletAddress,
    tickLower: item.lowerTick,
    tickUpper: item.upperTick,
    status: item.status,
    liquidity: item.liquidity,
    liquidityUsd: item.liquidityUsd,
    earnedUsd: item.earnedUsd,
    earnedUsdPercent: item.earnedUsdPercent,
    pnlUsd: item.pnlUsd,
    pnlUsdPercent: item.pnlUsdPercent,
    apr: item.apr ?? undefined,
    bonusUsd: item.bonusUsd,
    copies: item.copies,
    positionAgeMs: item.positionAgeMs,
    totalDeposit: item.totalDeposit,
    totalClaimedFeesRewards: item.totalClaimedFeesRewards,
    copyFarmer: item.copyFarmer,
    pair: symbolA && symbolB ? `${symbolA}/${symbolB}` : undefined,
    tokenSymbolA: symbolA || undefined,
    tokenSymbolB: symbolB || undefined,
    unclaimed: unclaimed.length > 0 ? unclaimed : undefined,
    ...chainTag(chain),
  };
}

export async function listPositionsV3(
  chain: ChainSpec,
  params: {
    owner: string;
    page?: number;
    pageSize?: number;
    sortField?: string;
    sortType?: string;
    poolAddress?: string;
    status?: number;
  },
): Promise<Result<EvmPositionPage, ByrealError>> {
  const result = await apiClient.post<ApiResponse<ApiV3PositionPage>>(API_V3_ENDPOINTS.POSITIONS_LIST, {
    owners: [{ chain: chain.name, address: normalizeAddress(chain, params.owner) }],
    page: params.page || 1,
    pageSize: params.pageSize || 20,
    sortField: params.sortField,
    sortType: params.sortType,
    poolAddress: params.poolAddress ? normalizeAddress(chain, params.poolAddress) : undefined,
    status: params.status ?? 0,
  });
  if (!result.ok) return result;
  const bizErr = businessError(result);
  if (bizErr) return { ok: false, error: bizErr };

  const data = result.value.result?.data;
  if (!data) return { ok: true, value: { positions: [], total: 0, poolMap: {} } };

  const poolMap = data.poolMap || {};
  return {
    ok: true,
    value: {
      positions: (data.positions || data.records || []).map((p) => toEvmPosition(chain, p, poolMap)),
      total: data.total,
      poolMap,
    },
  };
}

export async function listTopPositionsV3(
  chain: ChainSpec,
  params: { poolAddress: string; page?: number; pageSize?: number; sortField?: string; sortType?: string; status?: number },
): Promise<Result<EvmPositionPage & { page: number; pageSize: number }, ByrealError>> {
  const page = params.page || 1;
  const pageSize = params.pageSize || 20;

  const result = await apiClient.post<ApiResponse<ApiV3PositionPage>>(API_V3_ENDPOINTS.COPYFARMER_TOP_POSITIONS, {
    chainId: chain.apiChainId,
    poolAddress: normalizeAddress(chain, params.poolAddress),
    page,
    pageSize,
    sortField: params.sortField || 'liquidity',
    sortType: params.sortType || 'desc',
    status: params.status ?? 0,
  });
  if (!result.ok) return result;
  const bizErr = businessError(result);
  if (bizErr) return { ok: false, error: bizErr };

  const data = result.value.result?.data;
  if (!data) return { ok: true, value: { positions: [], total: 0, poolMap: {}, page, pageSize } };

  const poolMap = data.poolMap || {};
  return {
    ok: true,
    value: {
      positions: (data.records || data.positions || []).map((p) => toEvmPosition(chain, p, poolMap)),
      total: data.total,
      poolMap,
      page: data.pageNum ?? page,
      pageSize: data.pageSize ?? pageSize,
    },
  };
}

export interface EvmPositionDetail {
  tokenId: string;
  owner: string;
  poolAddress: string;
  status: number;
  tickLower: number;
  tickUpper: number;
  liquidity: string;
  pnlUsd?: string;
  pnlUsdPercent?: string;
  totalDeposit?: string;
  totalWithdraw?: string;
  totalClaimedFeeAndReward?: string;
  totalUnClaimedFeeAndReward?: string;
  openTime?: number;
  pool: ApiV3PoolMapEntry & { poolAddress?: string; tvl?: string; volumeUsd24h?: string };
  unclaimed: NonNullable<EvmPositionItem['unclaimed']>;
}

interface ApiV3PositionDetail {
  positionAddress: string;
  providerAddress: string;
  status: number;
  upperTick: number;
  lowerTick: number;
  liquidity: string;
  pnlUsd?: string;
  pnlUsdPercent?: string;
  totalDeposit?: string;
  totalWithdraw?: string;
  totalClaimedFeeAndReward?: string;
  totalUnClaimedFeeAndReward?: string;
  openTime?: number;
  pool: ApiV3PoolMapEntry & { poolAddress?: string; tvl?: string; volumeUsd24h?: string };
  unclaimedData?: ApiV3UnclaimedItem[] | null;
}

/** Position detail by tokenId (`address` param = tokenId on EVM) */
export async function getPositionDetailV3(
  chain: ChainSpec,
  tokenId: string,
): Promise<Result<EvmPositionDetail, ByrealError>> {
  const result = await apiClient.get<ApiResponse<ApiV3PositionDetail>>(API_V3_ENDPOINTS.POSITION_DETAIL, {
    address: tokenId,
    chain: chain.apiChainId,
  });
  if (!result.ok) return result;
  const bizErr = businessError(result);
  if (bizErr) return { ok: false, error: bizErr };

  const d = result.value.result?.data;
  if (!d) return { ok: false, error: apiError(`Position not found: ${tokenId}`) };
  return {
    ok: true,
    value: {
      tokenId: d.positionAddress,
      owner: d.providerAddress,
      poolAddress: d.pool?.poolAddress || '',
      status: d.status,
      tickLower: d.lowerTick,
      tickUpper: d.upperTick,
      liquidity: d.liquidity,
      pnlUsd: d.pnlUsd,
      pnlUsdPercent: d.pnlUsdPercent,
      totalDeposit: d.totalDeposit,
      totalWithdraw: d.totalWithdraw,
      totalClaimedFeeAndReward: d.totalClaimedFeeAndReward,
      totalUnClaimedFeeAndReward: d.totalUnClaimedFeeAndReward,
      openTime: d.openTime,
      pool: d.pool,
      unclaimed: (d.unclaimedData || []).map((u) => ({
        type: UNCLAIMED_TYPE[u.type] || 'fee',
        token: u.tokenAddress,
        symbol: u.tokenSymbol,
        amount: u.amount,
        priceUsd: u.price !== undefined ? parseFloat(u.price) : undefined,
      })),
    },
  };
}

// ============================================
// Rewards / Bonus (EVM)
// ============================================

export interface UnclaimViewItem {
  positionAddress: string;
  poolAddress?: string;
  tokenAddress: string;
  tokenSymbol: string;
  tokenDecimals?: number;
  amount: string;
  price?: string;
  /** unclaim-view numbering: 1 = fee, 2 = reward, 3 = bonus */
  type: number;
}

/** Pending rewards / bonus per position (unclaim-view numbering: 2 = reward, 3 = bonus) */
export async function getUnclaimViewV3(
  chain: ChainSpec,
  owner: string,
  types: number[],
): Promise<Result<UnclaimViewItem[], ByrealError>> {
  const result = await apiClient.post<ApiResponse<{ unclaimList?: UnclaimViewItem[] }>>(
    API_V3_ENDPOINTS.COPYFARMER_UNCLAIM_VIEW,
    { chainId: chain.apiChainId, owner: normalizeAddress(chain, owner), types },
  );
  if (!result.ok) return result;
  const bizErr = businessError(result);
  if (bizErr) return { ok: false, error: bizErr };
  return { ok: true, value: result.value.result?.data?.unclaimList || [] };
}

export interface EvmRewardClaimInfo {
  positionTokenId: string;
  tokenAddress: string;
  tokenDecimals: number;
  tokenSymbol: string;
  /** Cumulative synced amount (raw integer string) */
  syncedAmount: string;
  ruleId: number;
  ruleType: number;
  /** ms timestamp (the signed message carries seconds) */
  epochTime: number;
  /** EIP-712 typed data (base64 or JSON) — the signed source of truth */
  payLoad: string;
  /** Backend signer signature (65 bytes) */
  txSignature: string;
}

/**
 * Backend-signed EIP-712 claim vouchers.
 * encode712 numbering: 1 = reward, 2 = bonus (differs from unclaim-view).
 */
export async function encodeRewardClaim712(
  chain: ChainSpec,
  params: { walletAddress: string; positionTypes: Array<{ positionAddresses: string[]; type: 1 | 2 }> },
): Promise<Result<EvmRewardClaimInfo[], ByrealError>> {
  const result = await apiClient.post<ApiResponse<{ claimInfos?: EvmRewardClaimInfo[] }>>(
    API_V3_ENDPOINTS.REWARD_ENCODE_712,
    {
      walletAddress: normalizeAddress(chain, params.walletAddress),
      chainId: chain.apiChainId,
      positionTypes: params.positionTypes,
    },
  );
  if (!result.ok) return result;
  const bizErr = businessError(result);
  if (bizErr) return { ok: false, error: bizErr };
  return { ok: true, value: result.value.result?.data?.claimInfos || [] };
}

// ============================================
// Router V2 (EVM swap)
// ============================================

export interface RouterV2EvmSwapRequest {
  inputToken: string;
  outputToken: string;
  /** Raw amount (smallest unit) */
  amount: string;
  swapMode: 'in' | 'out';
  slippageBps: string;
  orderId: string;
  userAddress?: string;
  chainType: 'EVM';
  chainId: string;
  extraOptions: { deadlineSeconds?: number };
}

export type RouterV2Route =
  | { type: 'AMM'; pools: string[] }
  | { type: 'RFQ'; marketMaker: string }
  | { type: 'AGGREGATOR'; aggregator: string }
  | { type: 'WRAP'; wrappedToken: string };

export interface RouterV2EvmCall {
  encoding: 'EVM_CALL';
  to: string;
  data: string;
  value: string;
  gasLimit: string | null;
}

export interface RouterV2SwapResult {
  result: { retCode: number; retMsg: string };
  chainType?: string;
  chainId?: string;
  inputToken?: string;
  outputToken?: string;
  inAmount?: string;
  outAmount?: string;
  otherAmountThreshold?: string;
  priceImpactPct?: number | null;
  swapMode?: 'in' | 'out';
  executionPayload?: RouterV2EvmCall | { encoding: 'BASE64'; data: string } | null;
  networkFee?: string | null;
  routes?: RouterV2Route;
  executionUnits?: string | null;
  orderId?: string | null;
  quoteId?: string | null;
}

/** Router V2 rejects unknown request fields — callers must build the body from the whitelist type */
export async function routerV2Swap(
  request: RouterV2EvmSwapRequest,
): Promise<Result<RouterV2SwapResult, ByrealError>> {
  const result = await apiClient.post<RouterEnvelope<RouterV2SwapResult>>(
    API_V3_ENDPOINTS.ROUTER_V2_SWAP,
    request as unknown as Record<string, unknown>,
  );
  return unwrapRouter(result, 'No route found');
}

export const apiV3 = {
  listPools: listPoolsV3,
  getPoolInfo: getPoolInfoV3,
  getKlines: getKlinesV3,
  listTokens: listTokensV3,
  listAllTokens: listAllTokensV3,
  getTokenPrices: getTokenPricesV3,
  listPositions: listPositionsV3,
  listTopPositions: listTopPositionsV3,
  getPositionDetail: getPositionDetailV3,
  getUnclaimView: getUnclaimViewV3,
  encodeRewardClaim712,
  routerV2Swap,
};
