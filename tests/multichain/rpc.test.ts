/**
 * Mantle RPC throttling: sliding-window limiter, limits per RPC, and retries
 * that wait out the 1s rate-limit window (public RPC: eth_call 15/s per IP,
 * HTTP 429 / -32016). Writes are only retried when the node refused them.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Transport } from 'viem';

import {
  SlidingWindowLimiter,
  resolveRpcLimits,
  isRateLimitError,
  isTransientError,
  retryDelayMs,
  throttledHttp,
  PUBLIC_MANTLE_RPC,
  PUBLIC_RPC_LIMITS,
} from '../../src/evm/rpc.js';

afterEach(() => {
  vi.useRealTimers();
});

const rateLimited = () => Object.assign(new Error('HTTP request failed.'), { name: 'HttpRequestError', status: 429, details: '{"code":-32016,"message":"rate limit exceeded, please try it later."}' });
const serverError = () => Object.assign(new Error('HTTP request failed.'), { name: 'HttpRequestError', status: 502 });

/** Fake base transport: scripted results per call, records methods */
function fakeTransport(script: Array<'ok' | 'limited' | '502'>) {
  const calls: string[] = [];
  const base = (() => ({
    config: { key: 'fake', name: 'fake', type: 'http', retryCount: 0, timeout: 1000, request: undefined },
    value: {},
    request: async ({ method }: { method: string }) => {
      calls.push(method);
      const step = script.shift() ?? 'ok';
      if (step === 'limited') throw rateLimited();
      if (step === '502') throw serverError();
      return '0x1';
    },
  })) as unknown as Transport;
  return { base, calls };
}

function requestVia(transport: Transport) {
  return (transport({ retryCount: 0 } as never) as unknown as { request: (a: { method: string; params?: unknown[] }) => Promise<unknown> }).request;
}

describe('SlidingWindowLimiter', () => {
  it('lets at most N requests start in any window', async () => {
    vi.useFakeTimers();
    const limiter = new SlidingWindowLimiter(3, 1000);
    const started: number[] = [];
    const t0 = Date.now();
    const all = Array.from({ length: 7 }, () => limiter.acquire().then(() => started.push(Date.now() - t0)));
    await vi.advanceTimersByTimeAsync(2500);
    await Promise.all(all);
    expect(started.slice(0, 3)).toEqual([0, 0, 0]);
    expect(started[3]).toBeGreaterThanOrEqual(1000);
    expect(started[6]).toBeGreaterThanOrEqual(2000);
    for (let i = 3; i < started.length; i++) expect(started[i] - started[i - 3]).toBeGreaterThanOrEqual(1000);
  });

  it('is a no-op when the limit is 0', async () => {
    const limiter = new SlidingWindowLimiter(0);
    await Promise.all(Array.from({ length: 50 }, () => limiter.acquire()));
  });
});

describe('resolveRpcLimits', () => {
  it('applies the measured eth_call cap only to the public RPC', () => {
    expect(resolveRpcLimits(PUBLIC_MANTLE_RPC)).toEqual(PUBLIC_RPC_LIMITS);
    expect(resolveRpcLimits(`${PUBLIC_MANTLE_RPC}/`).ethCallsPerSecond).toBe(12);
    expect(resolveRpcLimits('https://mantle.example.com/key').ethCallsPerSecond).toBe(0);
  });

  it('honours the rps override (0 disables throttling)', () => {
    expect(resolveRpcLimits(PUBLIC_MANTLE_RPC, 5)).toMatchObject({ requestsPerSecond: 5, ethCallsPerSecond: 5 });
    expect(resolveRpcLimits(PUBLIC_MANTLE_RPC, 50)).toMatchObject({ requestsPerSecond: 50, ethCallsPerSecond: 12 });
    expect(resolveRpcLimits(PUBLIC_MANTLE_RPC, 0)).toMatchObject({ requestsPerSecond: 0, ethCallsPerSecond: 0 });
  });
});

describe('error classification', () => {
  it('recognises 429 / -32016 / rate-limit messages anywhere in the cause chain', () => {
    expect(isRateLimitError(rateLimited())).toBe(true);
    expect(isRateLimitError({ code: -32016, message: 'over rate limit' })).toBe(true);
    expect(isRateLimitError(new Error('wrapped', { cause: new Error('Details: rate limit exceeded') }))).toBe(true);
    expect(isRateLimitError(serverError())).toBe(false);
    expect(isTransientError(serverError())).toBe(true);
  });

  it('waits for the next window on rate limits', () => {
    expect(retryDelayMs(0, true, () => 0)).toBe(1000);
    expect(retryDelayMs(5, true, () => 0)).toBe(4000);
    expect(retryDelayMs(1, false, () => 0)).toBe(600);
  });
});

describe('throttledHttp retries', () => {
  it('retries a rate-limited read after waiting out the window', async () => {
    vi.useFakeTimers();
    const { base, calls } = fakeTransport(['limited', 'limited', 'ok']);
    const waits: number[] = [];
    const request = requestVia(throttledHttp(PUBLIC_MANTLE_RPC, PUBLIC_RPC_LIMITS, { onWait: (w) => waits.push(w.delayMs) }, base));
    const result = request({ method: 'eth_call' });
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(result).resolves.toBe('0x1');
    expect(calls).toEqual(['eth_call', 'eth_call', 'eth_call']);
    expect(waits.every((ms) => ms >= 1000)).toBe(true);
  });

  it('gives up after maxRetries', async () => {
    vi.useFakeTimers();
    const { base, calls } = fakeTransport(['limited', 'limited', 'limited']);
    const request = requestVia(throttledHttp(PUBLIC_MANTLE_RPC, { ...PUBLIC_RPC_LIMITS, maxRetries: 2 }, {}, base));
    const result = request({ method: 'eth_call' }).catch((e) => e);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(isRateLimitError(await result)).toBe(true);
    expect(calls).toHaveLength(3);
  });

  it('retries a rate-limited send but never a send that hit a server error', async () => {
    vi.useFakeTimers();
    const limited = fakeTransport(['limited', 'ok']);
    const send1 = requestVia(throttledHttp(PUBLIC_MANTLE_RPC, PUBLIC_RPC_LIMITS, {}, limited.base))({ method: 'eth_sendRawTransaction' });
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(send1).resolves.toBe('0x1');
    expect(limited.calls).toHaveLength(2);

    const failing = fakeTransport(['502', 'ok']);
    const send2 = requestVia(throttledHttp(PUBLIC_MANTLE_RPC, PUBLIC_RPC_LIMITS, {}, failing.base))({ method: 'eth_sendRawTransaction' }).catch((e) => e);
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await send2).status).toBe(502);
    expect(failing.calls).toHaveLength(1);
  });
});
