/**
 * Throttled JSON-RPC transport for Mantle
 *
 * Measured on the public RPC (https://rpc.mantle.xyz, 2026-10-29): eth_call is
 * limited to 15 requests per 1s window per IP (HTTP 429 / -32016 "rate limit
 * exceeded"); other methods passed 20-40 rps. JSON-RPC batches are counted
 * per call, so they do not help. viem's built-in retry (150/300/600 ms) gives
 * up inside one window, which is how CLI commands failed.
 *
 * Every request goes through a sliding-window limiter (one per process, shared
 * by the SDK and the wallet client); rate-limited requests wait for the next
 * window and retry. Concurrent CLI processes are not coordinated — the retry
 * covers that case.
 */

import { http, type Transport } from 'viem';

export const PUBLIC_MANTLE_RPC = 'https://rpc.mantle.xyz';

export interface RpcLimits {
  /** All methods, requests per second (0 = unlimited) */
  requestsPerSecond: number;
  /** eth_call requests per second (0 = unlimited) */
  ethCallsPerSecond: number;
  /** Retries after a rate-limit / transient error */
  maxRetries: number;
}

/** Below the measured 15 eth_call/s to leave room for timing jitter */
export const PUBLIC_RPC_LIMITS: RpcLimits = { requestsPerSecond: 25, ethCallsPerSecond: 12, maxRetries: 5 };
/** Custom RPCs: unknown limits, so only a general cap plus retries */
export const CUSTOM_RPC_LIMITS: RpcLimits = { requestsPerSecond: 25, ethCallsPerSecond: 0, maxRetries: 5 };

/**
 * Limits for an RPC URL. `rpsOverride` (config mantle_rpc_rps / MANTLE_RPC_RPS)
 * replaces the general cap; 0 turns throttling off (retries stay on).
 */
export function resolveRpcLimits(rpcUrl: string, rpsOverride?: number): RpcLimits {
  const base = rpcUrl.replace(/\/+$/, '') === PUBLIC_MANTLE_RPC ? PUBLIC_RPC_LIMITS : CUSTOM_RPC_LIMITS;
  if (rpsOverride === undefined || !Number.isFinite(rpsOverride) || rpsOverride < 0) return base;
  if (rpsOverride === 0) return { ...base, requestsPerSecond: 0, ethCallsPerSecond: 0 };
  return {
    ...base,
    requestsPerSecond: rpsOverride,
    ethCallsPerSecond: base.ethCallsPerSecond > 0 ? Math.min(base.ethCallsPerSecond, rpsOverride) : 0,
  };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** At most `limit` request starts in any `windowMs`; callers are served in order */
export class SlidingWindowLimiter {
  private starts: number[] = [];
  private tail: Promise<void> = Promise.resolve();

  constructor(
    private readonly limit: number,
    private readonly windowMs = 1000,
    private readonly now: () => number = Date.now,
  ) {}

  acquire(): Promise<void> {
    if (this.limit <= 0) return Promise.resolve();
    const turn = this.tail.then(() => this.waitForSlot());
    this.tail = turn.catch(() => undefined);
    return turn;
  }

  private async waitForSlot(): Promise<void> {
    for (;;) {
      const now = this.now();
      while (this.starts.length > 0 && now - this.starts[0] >= this.windowMs) this.starts.shift();
      if (this.starts.length < this.limit) {
        this.starts.push(now);
        return;
      }
      await sleep(this.windowMs - (now - this.starts[0]) + 1);
    }
  }
}

interface ErrorLike {
  name?: string;
  message?: string;
  details?: string;
  status?: number;
  code?: number;
  cause?: unknown;
}

function walk(e: unknown): ErrorLike[] {
  const out: ErrorLike[] = [];
  let cur: unknown = e;
  for (let i = 0; i < 8 && cur && typeof cur === 'object'; i++) {
    out.push(cur as ErrorLike);
    cur = (cur as ErrorLike).cause;
  }
  return out;
}

export function isRateLimitError(e: unknown): boolean {
  return walk(e).some(
    (x) =>
      x.status === 429 ||
      x.code === -32016 ||
      x.code === -32005 ||
      /rate limit|too many requests/i.test(`${x.message ?? ''} ${x.details ?? ''}`),
  );
}

/** Network hiccups / 5xx worth retrying for idempotent reads */
export function isTransientError(e: unknown): boolean {
  return walk(e).some(
    (x) =>
      (typeof x.status === 'number' && [408, 500, 502, 503, 504].includes(x.status)) ||
      x.name === 'TimeoutError' ||
      /fetch failed|ECONNRESET|ETIMEDOUT|socket hang up/i.test(x.message ?? ''),
  );
}

/** Rate-limit waits target the next 1s window; transient errors back off exponentially */
export function retryDelayMs(attempt: number, rateLimited: boolean, random: () => number = Math.random): number {
  const jitter = Math.floor(random() * 250);
  return rateLimited ? 1000 * Math.min(attempt + 1, 4) + jitter : 300 * 2 ** attempt + jitter;
}

/** Writes are retried only when the node refused them up front (rate limit) */
const NON_IDEMPOTENT = new Set(['eth_sendRawTransaction', 'eth_sendTransaction']);

export interface ThrottleHooks {
  onWait?: (info: { method: string; attempt: number; delayMs: number; reason: 'rate-limit' | 'transient' }) => void;
}

/** viem http transport with per-process throttling and rate-limit-aware retries */
export function throttledHttp(
  url: string,
  limits: RpcLimits,
  hooks: ThrottleHooks = {},
  /** Underlying transport (tests inject a fake); retries are handled here, not by viem */
  base: Transport = http(url, { retryCount: 0 }),
): Transport {
  const all = new SlidingWindowLimiter(limits.requestsPerSecond);
  const calls = new SlidingWindowLimiter(limits.ethCallsPerSecond);

  return (config) => {
    const transport = base({ ...config, retryCount: 0 });
    const request: typeof transport.request = async (args, options) => {
      for (let attempt = 0; ; attempt++) {
        await all.acquire();
        if (args.method === 'eth_call') await calls.acquire();
        try {
          return await transport.request(args, options);
        } catch (e) {
          const rateLimited = isRateLimitError(e);
          const retryable = rateLimited || (!NON_IDEMPOTENT.has(args.method) && isTransientError(e));
          if (!retryable || attempt >= limits.maxRetries) throw e;
          const delayMs = retryDelayMs(attempt, rateLimited);
          hooks.onWait?.({ method: args.method, attempt: attempt + 1, delayMs, reason: rateLimited ? 'rate-limit' : 'transient' });
          await sleep(delayMs);
        }
      }
    };
    return { ...transport, request };
  };
}
