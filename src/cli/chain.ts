/**
 * Command-level multi-chain helpers
 *
 * Resolve the chain for an action, or print the error in the requested
 * output format and exit — the same convention as other validation errors.
 */

import chalk from 'chalk';
import { resolveChainContext, type ChainContext } from '../core/chain.js';
import { getEnvProfile, getRequestedEnv, isEnvName, ENV_PROFILES } from '../core/env.js';
import { API_BASE_URL } from '../core/constants.js';
import { ByrealError, ErrorCodes } from '../core/errors.js';
import type { OutputFormat } from '../core/types.js';
import { outputError } from './output/formatters.js';

interface ChainGlobalOptions {
  chain?: string;
  output?: OutputFormat;
}

/** Resolve the chain or exit with INVALID_CHAIN / CHAIN_MISMATCH / CHAIN_NOT_AVAILABLE */
export function requireChainContext(
  globalOptions: ChainGlobalOptions,
  addressHints: Array<string | undefined> = [],
  options: { requireDeployment?: boolean } = {},
): ChainContext {
  try {
    return resolveChainContext(globalOptions, addressHints, options);
  } catch (e) {
    exitWithError(e, globalOptions.output || 'table');
  }
}

/** Print any error in the requested format and exit 1 */
export function exitWithError(e: unknown, format: OutputFormat): never {
  if (e instanceof ByrealError) {
    outputError(e.toJSON(), format);
  } else {
    const message = (e as Error)?.message || String(e);
    outputError({ code: ErrorCodes.UNKNOWN_ERROR, type: 'SYSTEM', message, retryable: false }, format);
    if (process.env.DEBUG && e instanceof Error) console.error(e.stack);
  }
  process.exit(1);
}

/**
 * Validate BYREAL_ENV and announce non-prod environments on stderr (stdout
 * stays pure JSON). Runs in the root preAction hook.
 */
export function checkEnvironment(format: OutputFormat): void {
  const requested = getRequestedEnv();
  if (requested && !isEnvName(requested)) {
    exitWithError(
      new ByrealError({
        code: ErrorCodes.INVALID_PARAMETER,
        type: 'VALIDATION',
        message: `Unknown BYREAL_ENV "${process.env.BYREAL_ENV}". Valid values: ${Object.keys(ENV_PROFILES).join(', ')}`,
        retryable: false,
      }),
      format,
    );
  }

  const env = getEnvProfile();
  if (env.name === 'prod') return;

  const mantle = env.mantle
    ? ` · Mantle contracts: ${env.mantle.label} (Mantle mainnet, real gas and tokens)`
    : '';
  console.error(chalk.yellow(`[BYREAL_ENV=${env.name}] API ${API_BASE_URL}${mantle}`));
  if (process.env.BYREAL_API_URL) {
    console.error(chalk.yellow(`[BYREAL_ENV=${env.name}] BYREAL_API_URL overrides the API host; Mantle contracts still follow BYREAL_ENV`));
  }
}
