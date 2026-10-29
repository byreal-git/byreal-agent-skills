/**
 * v3 client: chain params per endpoint, Mantle pool shape (per-side prices,
 * seconds openTime, chain tags), tokenId positions, inner ret_code errors.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../../src/api/client.js', () => ({ apiClient: { get, post } }));

import { apiV3 } from '../../src/api/v3.js';
import { CHAINS } from '../../src/core/chain.js';

const mantle = CHAINS.mantle;

function envelope(data: unknown, inner: Record<string, unknown> = {}) {
  return { ok: true, value: { retCode: 0, retMsg: '', result: { success: true, ret_code: 0, ret_msg: null, data, ...inner } } };
}

const POOL = {
  poolAddress: '0xfbef6196a76a470e2712c1098393310ecf8fa2e7',
  mintA: { mintInfo: { address: '0x09bc4e0d864854c6afb6eb9a9cdf58ac190d0df9', symbol: 'USDC', name: 'USD Coin', decimals: 6, logoURI: '' }, price: '1.001' },
  mintB: { mintInfo: { address: '0x1be06b70aaf71f7136a5ee02bb3bf27355f92373', symbol: 'TV2C', name: 'TV2C', decimals: 18, logoURI: '' }, price: '0.000986' },
  baseMint: { mintInfo: { address: '0x1be06b70aaf71f7136a5ee02bb3bf27355f92373', symbol: 'TV2C', name: 'TV2C', decimals: 18, logoURI: '' }, price: '0.000986' },
  quoteMint: { mintInfo: { address: '0x09bc4e0d864854c6afb6eb9a9cdf58ac190d0df9', symbol: 'USDC', name: 'USD Coin', decimals: 6, logoURI: '' }, price: '1.001' },
  feeRate: { fixFeeRate: '20000' },
  tvl: '1107.87',
  volumeUsd1d: '12.5',
  feeApr24h: '0.1',
  openTime: 1791961070,
  displayReversed: true,
  rewards: [],
};

beforeEach(() => {
  get.mockReset();
  post.mockReset();
});

describe('listPoolsV3', () => {
  it('sends chainId, tags the chain and prices each side by its own mint', async () => {
    get.mockResolvedValue(envelope({ total: 1, pageNum: 1, pageSize: 20, records: [POOL] }));
    const res = await apiV3.listPools(mantle, { pageSize: 20 });
    expect(get.mock.calls[0][1]).toMatchObject({ chainId: 5000, pageSize: 20 });
    if (!res.ok) throw res.error;
    const pool = res.value.pools[0];
    expect(pool).toMatchObject({ chain: 'mantle', chainId: 5000, fee_rate_bps: 200, pair: 'USDC/TV2C' });
    // displayReversed: baseMint is TV2C (mintB), but each side keeps its own price
    expect(pool.token_a.price_usd).toBe(1.001);
    expect(pool.token_b.price_usd).toBe(0.000986);
    expect(pool.current_price).toBeCloseTo(1.001 / 0.000986, 6);
    expect(pool.created_at).toBe(new Date(1791961070 * 1000).toISOString());
  });

  it('surfaces inner ret_code failures even when retCode is 0', async () => {
    get.mockResolvedValue(envelope(null, { success: false, ret_code: 1003, ret_msg: 'illegal argument for request' }));
    const res = await apiV3.listPools(mantle);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.message).toContain('illegal argument');
  });
});

describe('getPoolInfoV3', () => {
  it('uses the `chain` param and lower-cases the address', async () => {
    get.mockResolvedValue(envelope({ ...POOL, dayPriceRange: { lowPrice: '1000', highPrice: '1040' }, rpcState: { tick: 345732, tickSpacing: 1 } }));
    const res = await apiV3.getPoolInfo(mantle, '0xFBEF6196A76A470E2712C1098393310ECF8FA2E7');
    expect(get.mock.calls[0][1]).toEqual({ poolAddress: POOL.poolAddress, chain: 5000 });
    if (!res.ok) throw res.error;
    expect(res.value.pool.price_range_24h).toEqual({ low: 1000, high: 1040 });
    // 1 USDC = ~1015 TV2C, same orientation as the 24h range
    expect(res.value.pool.current_price).toBeGreaterThan(1000);
    expect(res.value.pool.current_price).toBeLessThan(1040);
    expect(res.value.rpcState?.tick).toBe(345732);
  });
});

describe('listPositionsV3', () => {
  it('posts owners[{chain}] and maps positionAddress to tokenId', async () => {
    post.mockResolvedValue(
      envelope({
        total: 1,
        positions: [
          {
            poolAddress: POOL.poolAddress,
            positionAddress: '1004',
            upperTick: 344697,
            lowerTick: 344094,
            status: 0,
            liquidityUsd: '986.2',
            unclaimedData: [{ positionAddress: '1004', tokenAddress: '0x09bc', tokenSymbol: 'USDC', amount: '0.1', price: '1', type: 1 }],
          },
        ],
        poolMap: { [POOL.poolAddress]: { mintA: { symbol: 'USDC' }, mintB: { symbol: 'TV2C' } } },
      }),
    );
    const res = await apiV3.listPositions(mantle, { owner: '0xEBDF913E1573FB4E96B218CFA51B2098D7AA3B91' });
    expect(post.mock.calls[0][1].owners).toEqual([{ chain: 'mantle', address: '0xebdf913e1573fb4e96b218cfa51b2098d7aa3b91' }]);
    if (!res.ok) throw res.error;
    const pos = res.value.positions[0];
    expect(pos.tokenId).toBe('1004');
    expect(pos).not.toHaveProperty('nftMintAddress');
    expect(pos.pair).toBe('USDC/TV2C');
    expect(pos.unclaimed?.[0]).toMatchObject({ type: 'fee', symbol: 'USDC', amount: '0.1' });
  });
});
