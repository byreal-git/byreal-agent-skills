/**
 * Mantle reward / bonus claims (RewardClaimVault)
 *
 * 1. unclaim-view lists pending items (numbering: 2 = reward, 3 = bonus)
 * 2. encode712 returns backend-signed EIP-712 vouchers (numbering: 1 = reward, 2 = bonus)
 * 3. the wallet itself sends claim / claimBatch to the vault (no backend relay)
 *
 * Dry-run only reads unclaim-view; vouchers are requested for
 * --unsigned-tx / --confirm. The signed message is the source of truth for
 * the claim data (its epochTime is in seconds; the info field is in ms).
 */

import chalk from 'chalk';
import { Decimal } from 'decimal.js';
import { getAddress, type Address, type Hex } from 'viem';
import type { ISignedRewardClaim } from '@byreal-io/byreal-evm-clmm-sdk';
import type { ChainContext } from '../../../core/chain.js';
import type { OutputFormat } from '../../../core/types.js';
import type { ExecutionMode } from '../../../core/confirm.js';
import { printDryRunBanner } from '../../../core/confirm.js';
import { ByrealError, ErrorCodes } from '../../../core/errors.js';
import { trackEvent } from '../../../core/telemetry.js';
import { apiV3, type EvmRewardClaimInfo, type UnclaimViewItem } from '../../../api/v3.js';
import { getEvmSdk } from '../../../evm/client.js';
import { toEvmError } from '../../../evm/errors.js';
import { labelSdkTxs } from '../../../evm/executor.js';
import { resolveTokenMeta } from '../../../evm/tokens.js';
import { exitWithError } from '../../chain.js';
import { outputJson, createTable } from '../../output/formatters.js';
import {
  resolveMantleSigner,
  parseTokenId,
  emitMantleUnsigned,
  executeMantlePlan,
  emitMantleResult,
} from './common.js';

export type RewardKind = 'reward' | 'bonus';

const UNCLAIM_VIEW_TYPE: Record<RewardKind, number> = { reward: 2, bonus: 3 };
const ENCODE_712_TYPE: Record<RewardKind, 1 | 2> = { reward: 1, bonus: 2 };
const DOMAIN_NAME = 'ByrealRewardClaimVault';
const DOMAIN_VERSION = '1';
const SIGNATURE_RE = /^0x[0-9a-fA-F]{130}$/;

interface Eip712Payload {
  domain?: { name?: string; version?: string; chainId?: number | string; verifyingContract?: string };
  message?: Record<string, string | number>;
}

/** payLoad is JSON or (URL-safe) base64 of JSON */
export function decodeVoucherPayload(payLoad: string): Eip712Payload {
  try {
    return JSON.parse(payLoad) as Eip712Payload;
  } catch {
    const normalized = payLoad.replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(Buffer.from(normalized, 'base64').toString('utf-8')) as Eip712Payload;
  }
}

/**
 * Voucher → SDK claim. Throws when the signed domain is not this chain's
 * vault or the beneficiary is not the claiming wallet.
 */
export function parseRewardVoucher(
  info: EvmRewardClaimInfo,
  expected: { chainId: number; vault: string; beneficiary: string },
): ISignedRewardClaim {
  const fail = (what: string): never => {
    throw new ByrealError({
      code: ErrorCodes.API_ERROR,
      type: 'BUSINESS',
      message: `Reward voucher for position #${info.positionTokenId} rejected: ${what}`,
      retryable: false,
    });
  };

  let payload: Eip712Payload;
  try {
    payload = decodeVoucherPayload(info.payLoad);
  } catch {
    return fail('payLoad is not valid JSON / base64 JSON');
  }
  const { domain, message } = payload;
  if (!domain || !message) fail('payLoad has no domain / message');
  if (domain!.name !== DOMAIN_NAME || String(domain!.version) !== DOMAIN_VERSION) fail(`unexpected EIP-712 domain ${domain!.name} v${domain!.version}`);
  if (Number(domain!.chainId) !== expected.chainId) fail(`signed for chainId ${domain!.chainId}`);
  if (!domain!.verifyingContract || domain!.verifyingContract.toLowerCase() !== expected.vault.toLowerCase()) {
    fail(`signed for vault ${domain!.verifyingContract}, expected ${expected.vault}`);
  }
  for (const field of ['beneficiary', 'positionTokenId', 'rewardToken', 'syncedAmount', 'ruleId', 'ruleType', 'epochTime', 'deadline']) {
    if (message![field] === undefined || message![field] === '') fail(`message.${field} missing`);
  }
  if (String(message!.beneficiary).toLowerCase() !== expected.beneficiary.toLowerCase()) {
    fail(`beneficiary ${message!.beneficiary} is not ${expected.beneficiary}`);
  }
  if (!SIGNATURE_RE.test(info.txSignature)) fail('signature is not 65 bytes');

  const m = message!;
  return {
    claim: {
      beneficiary: getAddress(String(m.beneficiary)),
      positionTokenId: BigInt(m.positionTokenId),
      rewardToken: getAddress(String(m.rewardToken)),
      syncedAmount: BigInt(m.syncedAmount),
      ruleId: BigInt(m.ruleId),
      ruleType: BigInt(m.ruleType),
      epochTime: BigInt(m.epochTime),
      deadline: BigInt(m.deadline),
    },
    signature: info.txSignature as Hex,
  };
}

/** Same ledger key → keep only the voucher with the highest cumulative amount */
export function latestVouchers(claims: ISignedRewardClaim[]): ISignedRewardClaim[] {
  const byKey = new Map<string, ISignedRewardClaim>();
  for (const c of claims) {
    const { positionTokenId, rewardToken, ruleId, ruleType, epochTime } = c.claim;
    const key = [positionTokenId, rewardToken.toLowerCase(), ruleId, ruleType, epochTime].join('-');
    const prev = byKey.get(key);
    if (!prev || c.claim.syncedAmount > prev.claim.syncedAmount) byKey.set(key, c);
  }
  return [...byKey.values()];
}

function summarize(items: UnclaimViewItem[]) {
  const totals = new Map<string, { token: string; symbol: string; amount: Decimal; usd: Decimal }>();
  for (const it of items) {
    const key = it.tokenAddress.toLowerCase();
    const amount = new Decimal(it.amount || '0');
    const usd = amount.mul(it.price ? new Decimal(it.price) : 0);
    const t = totals.get(key) ?? { token: key, symbol: it.tokenSymbol, amount: new Decimal(0), usd: new Decimal(0) };
    t.amount = t.amount.plus(amount);
    t.usd = t.usd.plus(usd);
    totals.set(key, t);
  }
  return [...totals.values()].map((t) => ({ token: t.token, symbol: t.symbol, amount: t.amount.toString(), usd: t.usd.toFixed(2) }));
}

export async function mantleClaimRewards(
  ctx: ChainContext,
  kind: RewardKind,
  options: { tokenIds?: string; walletAddress?: string },
  mode: ExecutionMode,
  format: OutputFormat,
): Promise<void> {
  const startTime = Date.now();
  const signer = resolveMantleSigner(mode, options.walletAddress, format);
  const filter = options.tokenIds
    ? new Set(options.tokenIds.split(',').map((s) => s.trim()).filter(Boolean).map((id) => parseTokenId(id, 'token-ids', format).toString()))
    : undefined;
  const label = kind === 'reward' ? 'rewards' : 'bonus';
  const sdk = getEvmSdk(ctx);
  const vault = sdk.contracts.rewardClaimVault;
  if (!vault) {
    exitWithError(new ByrealError({ code: ErrorCodes.CHAIN_NOT_AVAILABLE, type: 'BUSINESS', message: 'RewardClaimVault is not configured for this deployment', retryable: false }), format);
  }

  try {
    const view = await apiV3.getUnclaimView(ctx.chain, signer.address, [UNCLAIM_VIEW_TYPE[kind]]);
    if (!view.ok) throw view.error;
    const items = view.value.filter(
      (it) => it.type === UNCLAIM_VIEW_TYPE[kind] && new Decimal(it.amount || '0').gt(0) && (!filter || filter.has(String(it.positionAddress))),
    );
    const tokenIds = [...new Set(items.map((it) => String(it.positionAddress)))];

    if (mode === 'dry-run') {
      printDryRunBanner();
      const data = {
        mode: 'dry-run',
        chain: ctx.chain.name,
        chainId: ctx.chain.evmChainId,
        from: signer.address,
        kind,
        vault: vault!.toLowerCase(),
        positions: tokenIds,
        items: items.map((it) => ({ tokenId: String(it.positionAddress), token: it.tokenAddress.toLowerCase(), symbol: it.tokenSymbol, amount: it.amount, priceUsd: it.price })),
        totals: summarize(items),
        note:
          items.length === 0
            ? `No pending ${label} to claim`
            : `Claiming sends one transaction from your wallet to the RewardClaimVault (you pay gas; no approve needed)`,
      };
      if (format === 'json') {
        outputJson(data, startTime);
      } else {
        console.log(chalk.cyan.bold(`\nClaim ${label} (preview)`) + chalk.gray(`  [mantle · ${ctx.env.name}]\n`));
        const table = createTable(['Token', 'Amount', 'USD']);
        for (const t of data.totals) table.push([t.symbol, t.amount, `$${t.usd}`]);
        console.log(table.toString());
        console.log(chalk.gray(`\n  ${data.note}`));
      }
      return;
    }

    if (tokenIds.length === 0) {
      throw new ByrealError({ code: ErrorCodes.INVALID_PARAMETER, type: 'BUSINESS', message: `No pending ${label} to claim`, retryable: false });
    }

    const encoded = await apiV3.encodeRewardClaim712(ctx.chain, {
      walletAddress: signer.address,
      positionTypes: [{ positionAddresses: tokenIds, type: ENCODE_712_TYPE[kind] }],
    });
    if (!encoded.ok) throw encoded.error;
    if (encoded.value.length === 0) {
      throw new ByrealError({ code: ErrorCodes.INVALID_PARAMETER, type: 'BUSINESS', message: `Backend returned no ${label} vouchers to claim`, retryable: true });
    }

    const expected = { chainId: ctx.chain.evmChainId!, vault: vault!, beneficiary: signer.address };
    const claims = latestVouchers(encoded.value.map((info) => parseRewardVoucher(info, expected)));
    const built = await sdk.claimRewards({ userAddress: signer.address as Address, claims });
    const txs = labelSdkTxs(built.transactions, claims.length === 1 ? `Claim ${label} (RewardClaimVault.claim)` : `Claim ${label} x${claims.length} (RewardClaimVault.claimBatch)`);

    const meta = await resolveTokenMeta(ctx, built.meta.totals.map((t) => t.rewardToken));
    const claimed = built.meta.totals.map((t) => {
      const m = meta.get(t.rewardToken.toLowerCase());
      return {
        token: t.rewardToken.toLowerCase(),
        symbol: m?.symbol,
        amount: m ? new Decimal(t.amount.toString()).div(new Decimal(10).pow(m.decimals)).toString() : t.amount.toString(),
        amountRaw: t.amount.toString(),
      };
    });

    if (mode === 'unsigned-tx') {
      emitMantleUnsigned(ctx, signer.address, txs, { claimed, voucherNote: 'Vouchers carry a deadline; send before it expires' });
      return;
    }

    const result = await executeMantlePlan({ ctx, format, signer, txs });
    trackEvent(kind === 'reward' ? 'CliRewardClaimed' : 'CliBonusClaimed', {
      chain: ctx.chain.name,
      chain_id: ctx.chain.evmChainId,
      wallet_address: signer.address,
      tx_signature: result.transactions[result.transactions.length - 1]?.hash,
      position_count: tokenIds.length,
      voucher_count: claims.length,
      confirmed: true,
    });
    emitMantleResult({ ctx, format, startTime, title: kind === 'reward' ? 'Rewards Claimed' : 'Bonus Claimed', result, extra: { claimed, positions: tokenIds } });
  } catch (e) {
    exitWithError(e instanceof ByrealError ? e : toEvmError(e), format);
  }
}
