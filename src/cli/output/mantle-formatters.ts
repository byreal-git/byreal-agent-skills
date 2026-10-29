/**
 * Table formatters for Mantle (EVM) output
 *
 * JSON output goes through outputJson like Solana; these only cover table
 * mode where the Solana formatters assume NFT mints / SOL.
 */

import chalk from 'chalk';
import type { EvmPositionItem } from '../../api/v3.js';
import { createTable, formatUsd, formatPercent, formatAge } from './formatters.js';

export function outputMantleHeader(title: string, env: string): void {
  console.log(chalk.cyan.bold(`\n${title}`) + chalk.gray(`  [mantle · ${env}]\n`));
}

function signedUsd(raw?: string): string {
  if (!raw) return '-';
  const v = parseFloat(raw);
  return v < 0 ? chalk.red(`-${formatUsd(Math.abs(v))}`) : chalk.green(formatUsd(v));
}

export function outputMantlePositionsTable(positions: EvmPositionItem[], total: number): void {
  const table = createTable(['Pair', 'Token ID', 'Pool', 'Liquidity', 'Earned', 'PnL', 'Bonus', 'Status']);
  for (const pos of positions) {
    table.push([
      chalk.white.bold(pos.pair || '?/?'),
      chalk.white(pos.tokenId),
      chalk.gray(pos.poolAddress),
      pos.liquidityUsd ? formatUsd(parseFloat(pos.liquidityUsd)) : '-',
      pos.earnedUsd ? formatUsd(parseFloat(pos.earnedUsd)) : '-',
      signedUsd(pos.pnlUsd),
      pos.bonusUsd ? formatUsd(parseFloat(pos.bonusUsd)) : '-',
      pos.status === 0 ? chalk.green('Active') : chalk.gray('Closed'),
    ]);
  }
  console.log(table.toString());
  console.log(chalk.gray(`\nShowing ${positions.length} of ${total} positions`));
}

export interface MantleTopPositionRow extends EvmPositionItem {
  inRange?: boolean;
  priceLower?: string;
  priceUpper?: string;
}

export function outputMantleTopPositionsTable(positions: MantleTopPositionRow[], total: number): void {
  const table = createTable(['Rank', 'Pair', 'Token ID', 'Wallet', 'Liquidity', 'Earned', 'PnL', 'Copies', 'Age', 'Range', 'Price Range']);
  positions.forEach((pos, i) => {
    const range = pos.inRange === true ? chalk.green('In') : pos.inRange === false ? chalk.red('Out') : chalk.gray('-');
    table.push([
      chalk.white.bold(String(i + 1)),
      chalk.white.bold(pos.pair || '?/?'),
      chalk.white(pos.tokenId),
      chalk.gray(pos.walletAddress || '-'),
      pos.liquidityUsd ? formatUsd(parseFloat(pos.liquidityUsd)) : '-',
      pos.earnedUsd ? formatUsd(parseFloat(pos.earnedUsd)) : '-',
      signedUsd(pos.pnlUsd),
      String(pos.copies ?? 0),
      pos.positionAgeMs ? formatAge(pos.positionAgeMs) : '-',
      range,
      pos.priceLower && pos.priceUpper ? chalk.gray(`${pos.priceLower} → ${pos.priceUpper}`) : chalk.gray('-'),
    ]);
  });
  console.log(table.toString());
  console.log(chalk.gray(`\nShowing ${positions.length} of ${total} positions`));
}

export interface MantleOverview {
  chain: string;
  chainId: number;
  tvl: number;
  volume_24h_usd: number;
  fee_24h_usd: number;
  pools_count: number;
  tvl_change_24h: number | null;
  volume_change_24h: number | null;
  volume_all: number | null;
  fee_change_24h: number | null;
  fee_all: number | null;
  note: string;
}

export function outputMantleOverviewTable(overview: MantleOverview, env: string): void {
  outputMantleHeader('Byreal DEX Overview', env);
  const table = createTable(['Metric', 'Value', 'Change (24h)']);
  const change = (v: number | null) => (v === null ? '-' : formatPercent(v));
  table.push(
    ['TVL', formatUsd(overview.tvl), change(overview.tvl_change_24h)],
    ['Volume (24h)', formatUsd(overview.volume_24h_usd), change(overview.volume_change_24h)],
    ['Fees (24h)', formatUsd(overview.fee_24h_usd), change(overview.fee_change_24h)],
    ['Total Pools', overview.pools_count.toString(), '-'],
  );
  console.log(table.toString());
  console.log(chalk.gray(`\n  ${overview.note}`));
}

export interface MantleBalanceRow {
  token: string;
  symbol: string;
  amount: string;
  amount_raw: string;
  decimals: number;
  is_native: boolean;
  price_usd?: number;
  amount_usd?: string;
}

export function outputMantleWalletBalance(data: { address: string; native: MantleBalanceRow; tokens: MantleBalanceRow[] }, env: string): void {
  outputMantleHeader(`Balance: ${data.address}`, env);
  const table = createTable(['Symbol', 'Token', 'Balance']);
  for (const row of [data.native, ...data.tokens]) {
    table.push([
      chalk.white.bold(row.symbol),
      chalk.gray(row.is_native ? 'native (gas)' : row.token),
      `${row.amount}${row.amount_usd ? ` ${chalk.green(row.amount_usd)}` : ''}`,
    ]);
  }
  console.log(table.toString());
  console.log(chalk.gray(`\n  ${data.tokens.length} ERC-20 token(s) with balance (from the Byreal Mantle token list)`));
}

export function outputMantleKeyValue(title: string, env: string, rows: Array<[string, string | undefined]>): void {
  outputMantleHeader(title, env);
  const table = createTable(['Field', 'Value']);
  for (const [k, v] of rows) {
    if (v !== undefined && v !== '') table.push([k, v]);
  }
  console.log(table.toString());
}
