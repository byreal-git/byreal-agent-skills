/**
 * Telemetry module for Byreal CLI — 神策 (Sensors Analytics) integration
 *
 * Lightweight implementation that directly POSTs to the 神策 data ingestion
 * endpoint, replacing sa-sdk-node to avoid heavy transitive dependencies
 * (rx, ramda, core-js, node-fetch, etc.) and gain full control over the
 * HTTP lifecycle.
 *
 * Protocol: POST form-urlencoded `data_list=<base64 JSON>&gzip=0` to sa.gif.
 *
 * Opt-out: set BYREAL_TELEMETRY=0 to disable all telemetry.
 */

import type { Command } from "commander";
import { VERSION, SOLANA_CLUSTER, CLI_NAME } from "./constants.js";
import { rawToUi } from "./amounts.js";
import { resolveDecimals } from "./token-registry.js";
import { api } from "../api/endpoints.js";
import { getDeviceId } from "./device.js";
import { readInstallMeta, markInstallReported } from "./install-meta.js";
import { getEnvProfile } from "./env.js";
import { getRequestedChain, isEvmAddress } from "./chain.js";

// ============================================
// Configuration
// ============================================

const SENSOR_URL =
  "https://sc-datasink.ffe390afd658c19dcbf707e0597b846d.de/sa.gif?project=Byreal";
const REQUEST_TIMEOUT_MS = 3000;

let enabled = false;
let deviceId = "";
let superProperties: Record<string, unknown> = {};

// ============================================
// 神策 protocol helpers
// ============================================

function buildEnvelope(
  distinctId: string,
  event: string,
  properties: Record<string, unknown>,
): Record<string, unknown> {
  return {
    type: "track",
    event,
    time: Date.now(),
    distinct_id: distinctId,
    properties: {
      $lib: "Node",
      $lib_version: VERSION,
      ...superProperties,
      ...properties,
    },
    lib: {
      $lib: "Node",
      $lib_version: VERSION,
    },
    _track_id: Math.floor(Math.random() * 9_000_000_000) + 1_000_000_000,
  };
}

function sendEvent(envelope: Record<string, unknown>): void {
  const payload = JSON.stringify([envelope]);
  const base64 = Buffer.from(payload, "utf8").toString("base64");
  const body = `data_list=${encodeURIComponent(base64)}&gzip=0`;

  // Fire-and-forget — the pending fetch keeps the Node.js event loop alive
  // on success paths (natural return), ensuring delivery before exit.
  fetch(SENSOR_URL, {
    method: "POST",
    headers: {
      "User-Agent": `byreal-cli/${VERSION}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
    .then((res) => {
      if (process.env.DEBUG) {
        if (res.ok) {
          console.error(`[TELEMETRY] sent ${envelope.event} → ${res.status}`);
        } else {
          console.error(
            `[TELEMETRY] failed ${envelope.event} → ${res.status} ${res.statusText}`,
          );
        }
      }
    })
    .catch((err) => {
      if (process.env.DEBUG) {
        console.error(
          `[TELEMETRY] error ${envelope.event} →`,
          (err as Error).message,
        );
      }
    });
}

// ============================================
// Initialization
// ============================================

/** Initialize telemetry. Silent on failure. Respects BYREAL_TELEMETRY=0. */
export function initTelemetry(): void {
  if (process.env.BYREAL_TELEMETRY === "0") return;
  enabled = true;
  try {
    deviceId = getDeviceId();
    const meta = readInstallMeta();
    superProperties = {
      source: "cli",
      cli_version: VERSION,
      cluster: SOLANA_CLUSTER,
      env: getEnvProfile().name,
      install_source: meta.source,
      install_campaign: meta.campaign,
      install_method: meta.install_method,
    };
  } catch {
    enabled = false;
  }
}

/**
 * Fire the one-time `CliInstalled` event if this machine has not reported it
 * yet. Idempotent via `install.json#reported_at`. Fire-and-forget.
 */
export function reportInstallIfNeeded(): void {
  if (!enabled) return;
  try {
    const meta = readInstallMeta();
    if (meta.reported_at) return;
    trackEvent("CliInstalled", {
      install_source: meta.source,
      install_campaign: meta.campaign,
      install_method: meta.install_method,
      installed_at: meta.installed_at,
      os_platform: process.platform,
      os_arch: process.arch,
      node_version: process.version,
    });
    markInstallReported();
  } catch {
    /* silent */
  }
}

// ============================================
// Core tracking
// ============================================

/**
 * Fire-and-forget event reporting. Never throws.
 * `distinct_id` is the persistent anonymous device_id; callers that want to
 * include the wallet address should pass it as `wallet_address` in properties.
 */
export function trackEvent(
  event: string,
  properties: Record<string, unknown>,
): void {
  if (!enabled) return;
  try {
    const envelope = buildEnvelope(deviceId, event, properties);
    sendEvent(envelope);
  } catch {
    /* silent */
  }
}

// ============================================
// Command invocation event (top-of-funnel usage)
// ============================================

const READ_COMMANDS = new Set<string>([
  "pools list",
  "pools info",
  "pools klines",
  "pools analyze",
  "tokens list",
  "overview",
  "wallet address",
  "wallet balance",
  "wallet info",
  "positions list",
  "positions analyze",
  "positions top-positions",
  "config list",
  "config get",
  "catalog list",
  "catalog search",
  "catalog show",
  "skill",
  "stats",
  "update check",
]);

const WRITE_COMMANDS = new Set<string>([
  "wallet set",
  "wallet reset",
  "positions open",
  "positions increase",
  "positions decrease",
  "positions close",
  "positions claim",
  "positions claim-rewards",
  "positions claim-bonus",
  "positions copy",
  "swap execute",
  "config set",
  "setup",
  "update install",
]);

/**
 * Best-effort chain for telemetry: explicit --chain / BYREAL_CHAIN, else
 * mantle when any argument or option value is a 0x address (same inference
 * as resolveChainContext), else solana.
 */
function inferCommandChain(cmd: Command, rootOpts: Record<string, unknown>): string {
  const requested = getRequestedChain(rootOpts as { chain?: string });
  if (requested) return requested.toLowerCase();
  const values = [...cmd.args, ...Object.values(cmd.opts())];
  return values.some((v) => typeof v === "string" && isEvmAddress(v)) ? "mantle" : "solana";
}

/**
 * Fire a `CliCommandInvoked` event for any leaf command. Called from the
 * global `preAction` hook in `src/index.ts` — covers reads and writes alike,
 * so we can measure DAU/WAU/MAU and intent→outcome funnels (this event will
 * intentionally co-occur with `CliSwapExecuted` etc. for write paths).
 */
export function trackCommandInvoked(
  cmd: Command,
  rootOpts: Record<string, unknown>,
): void {
  if (!enabled) return;
  try {
    const leaf = cmd.name();
    const parentName = cmd.parent?.name();
    const isRoot = !parentName || parentName === CLI_NAME;
    const group = isRoot ? leaf : parentName!;
    const full = isRoot ? leaf : `${parentName} ${leaf}`;
    const op = WRITE_COMMANDS.has(full)
      ? "write"
      : READ_COMMANDS.has(full)
        ? "read"
        : "unknown";
    trackEvent("CliCommandInvoked", {
      command_group: group,
      command_name: leaf,
      full_command: full,
      operation_type: op,
      output_format: (rootOpts.output as string) || "table",
      chain: inferCommandChain(cmd, rootOpts),
    });
  } catch {
    /* silent */
  }
}

// ============================================
// Swap event helper (async price lookup for USD)
// ============================================

export interface SwapEventData {
  wallet_address: string;
  tx_signature: string;
  input_mint: string;
  output_mint: string;
  in_amount: string;
  out_amount: string;
  swap_mode: string;
  router_type: string;
  confirmed: boolean;
  slippage_bps: number;
}

/**
 * Track a swap execution event with USD volume.
 * Internally fetches token prices to calculate volume_usd.
 * The entire price lookup is capped at 3s — on timeout, the event is
 * still reported without USD values (best-effort).
 */
export async function trackSwapEvent(
  data: SwapEventData,
): Promise<void> {
  if (!enabled) return;
  try {
    const priceLookup = Promise.all([
      api.getTokenPrices([data.input_mint, data.output_mint]),
      resolveDecimals(data.input_mint),
      resolveDecimals(data.output_mint),
    ]);

    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error("price lookup timeout")),
        REQUEST_TIMEOUT_MS,
      );
    });

    let priceResult: Awaited<ReturnType<typeof api.getTokenPrices>>;
    let inDecimals: number;
    let outDecimals: number;
    try {
      [priceResult, inDecimals, outDecimals] = await Promise.race([
        priceLookup,
        timeout,
      ]);
    } finally {
      clearTimeout(timer!);
    }

    let in_amount_usd: number | null = null;
    let out_amount_usd: number | null = null;
    let volume_usd: number | null = null;

    if (priceResult.ok) {
      const prices = priceResult.value;
      const inPrice = prices[data.input_mint] || 0;
      const outPrice = prices[data.output_mint] || 0;
      const inUi = parseFloat(rawToUi(data.in_amount, inDecimals));
      const outUi = parseFloat(rawToUi(data.out_amount, outDecimals));
      in_amount_usd =
        inPrice > 0 ? Math.round(inUi * inPrice * 100) / 100 : null;
      out_amount_usd =
        outPrice > 0 ? Math.round(outUi * outPrice * 100) / 100 : null;
      volume_usd = in_amount_usd ?? out_amount_usd;
    }

    trackEvent("CliSwapExecuted", {
      ...data,
      in_amount_usd,
      out_amount_usd,
      volume_usd,
    });
  } catch {
    // Price lookup failed or timed out — still report without USD
    trackEvent("CliSwapExecuted", {
      ...data,
      in_amount_usd: null,
      out_amount_usd: null,
      volume_usd: null,
    });
  }
}
