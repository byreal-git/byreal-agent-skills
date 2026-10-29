/**
 * Pool transform: token_a/token_b USD prices and current_price follow the
 * on-chain mintA/mintB order, even when the API flips base/quote for display
 * (displayReversed — baseMint is mintB there). Fixtures are prod snapshots.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('../../src/api/client.js', () => ({ apiClient: { get } }));

import { api, transformPool, type ApiSimplePoolInfo } from '../../src/api/endpoints.js';

function mint(address: string, symbol: string, decimals: number, price: string) {
  return { mintInfo: { address, symbol, name: symbol, decimals, logoURI: '' }, price };
}

const USDC = mint('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 'USDC', 6, '1.0011');
const TWO_Z = mint('J6pQQ3FAcJQeWPPGppWRb4nM8jU3wLyYbRrLh7feMfvd', '2Z', 8, '0.029065403736');
const SOL = mint('So11111111111111111111111111111111111111112', 'SOL', 9, '99.94');
const BBSOL = mint('Bybit2vBJGhPF52GBdNaQfUJ6ZpThSgHBobjWZpLPb4B', 'bbSOL', 9, '117.54');
const MNT = mint('4SoQ8UkWfeDH47T56PA53CZCeW4KytYCiU65CwBWoJUt', 'MNT', 9, '0.49046141836');

// mintA=USDC, mintB=2Z, displayed as 2Z/USDC
const REVERSED: ApiSimplePoolInfo = {
  poolAddress: '3DbStN7JQ7XJJDNhSk8c7NPX2WX5qMtUFFqudjaFjuSU',
  mintA: USDC,
  mintB: TWO_Z,
  baseMint: TWO_Z,
  quoteMint: USDC,
  displayReversed: true,
  feeRate: { fixFeeRate: '2000', decayFeeInUse: 0, decayFeeInitFeeRate: 0, decayFeeDecreaseRate: 0, decayFeeDecreaseInterval: 0 },
  tvl: '24365.49',
  dayPriceRange: { lowPrice: '34.403648057168988063', highPrice: '35.768320193147262541' },
};

const NORMAL: ApiSimplePoolInfo = {
  poolAddress: '8HPQzqMDoDcRDMh3Si75EGWh276QbcVrfHvrNFVPnW8s',
  mintA: MNT,
  mintB: USDC,
  baseMint: MNT,
  quoteMint: USDC,
  displayReversed: false,
};

describe('transformPool', () => {
  it('prices each side by its own mint when displayReversed', () => {
    const pool = transformPool(REVERSED);
    expect(pool.pair).toBe('USDC/2Z');
    expect(pool.token_a).toMatchObject({ mint: USDC.mintInfo.address, symbol: 'USDC', price_usd: 1.0011 });
    expect(pool.token_b).toMatchObject({ mint: TWO_Z.mintInfo.address, symbol: '2Z', price_usd: 0.029065403736 });
  });

  it('quotes current_price as 1 mintA = ? mintB when displayReversed', () => {
    const pool = transformPool(REVERSED);
    expect(pool.current_price).toBeCloseTo(1.0011 / 0.029065403736, 8);
    // Same orientation as the on-chain 24h range (~34.4–35.8 2Z per USDC), not its inverse
    expect(pool.current_price).toBeGreaterThan(34.4);
    expect(pool.current_price).toBeLessThan(35.8);
  });

  it('keeps the non-reversed orientation unchanged', () => {
    const pool = transformPool(NORMAL);
    expect(pool.pair).toBe('MNT/USDC');
    expect(pool.token_a.price_usd).toBe(0.49046141836);
    expect(pool.token_b.price_usd).toBe(1.0011);
    expect(pool.current_price).toBeCloseTo(0.49046141836 / 1.0011, 10);
  });

  it('reports current_price 0 when mintB has no price', () => {
    const pool = transformPool({ ...REVERSED, mintB: { ...TWO_Z, price: '' } });
    expect(pool.token_b.price_usd).toBe(0);
    expect(pool.current_price).toBe(0);
  });
});

describe('getPoolInfo', () => {
  beforeEach(() => get.mockReset());

  it('returns per-mint prices and an A/B price that matches the 24h range on a reversed pool', async () => {
    // mintA=SOL, mintB=bbSOL, displayed as bbSOL/SOL
    get.mockResolvedValue({
      ok: true,
      value: {
        retCode: 0,
        retMsg: '',
        result: {
          success: true,
          data: {
            poolAddress: '87pbGHxigtjdMovzkAAFEe8XFVTETjDomoEFfpSFd2yD',
            mintA: SOL,
            mintB: BBSOL,
            baseMint: BBSOL,
            quoteMint: SOL,
            displayReversed: true,
            dayPriceRange: { lowPrice: '0.850319131213932804', highPrice: '0.850319209446906396' },
          },
        },
      },
    });

    const res = await api.getPoolInfo('87pbGHxigtjdMovzkAAFEe8XFVTETjDomoEFfpSFd2yD');
    if (!res.ok) throw res.error;
    const pool = res.value;
    expect(pool.token_a).toMatchObject({ symbol: 'SOL', price_usd: 99.94 });
    expect(pool.token_b).toMatchObject({ symbol: 'bbSOL', price_usd: 117.54 });
    expect(pool.current_price).toBeCloseTo(0.8503, 4);
    expect(pool.price_range_24h.low).toBeCloseTo(pool.current_price, 3);
  });
});
