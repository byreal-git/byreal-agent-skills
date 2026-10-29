/**
 * Backend environment profiles
 *
 * `BYREAL_ENV` switches the API host and the Mantle contract deployment as a
 * pair, so the backend never indexes one deployment while the EVM SDK targets
 * another. Unset = prod: same host as before multi-chain, Mantle not available.
 */

export type ByrealEnvName = 'prod' | 'perf';

export interface MantleDeployment {
  /** `profileId` passed to `new EvmClmmSdk()` */
  sdkProfileId: 'test' | 'prod';
  /** Deployment name shown in banners and errors */
  label: string;
}

export interface EnvProfile {
  name: ByrealEnvName;
  apiBaseUrl: string;
  /** null = no Mantle contracts for this environment */
  mantle: MantleDeployment | null;
}

export const ENV_PROFILES: Record<ByrealEnvName, EnvProfile> = {
  prod: {
    name: 'prod',
    apiBaseUrl: 'https://api2.byreal.io',
    // Mantle production contracts are not deployed yet
    mantle: null,
  },
  perf: {
    name: 'perf',
    apiBaseUrl: 'https://api2.bybit-perf-1.bybit.com',
    // Indexes the mantle-test-v2 deployment (= SDK profile 'test'), on Mantle mainnet
    mantle: { sdkProfileId: 'test', label: 'mantle-test-v2' },
  },
};

export const DEFAULT_ENV: ByrealEnvName = 'prod';

export function isEnvName(value: string): value is ByrealEnvName {
  return Object.prototype.hasOwnProperty.call(ENV_PROFILES, value);
}

/** Raw `BYREAL_ENV` value (lower-cased), or undefined when unset */
export function getRequestedEnv(): string | undefined {
  const raw = process.env.BYREAL_ENV?.trim().toLowerCase();
  return raw ? raw : undefined;
}

/**
 * Active profile. Unknown `BYREAL_ENV` values fall back to prod here because
 * this runs at import time (API_BASE_URL); the root preAction hook rejects
 * them before any command runs.
 */
export function getEnvProfile(): EnvProfile {
  const requested = getRequestedEnv();
  return requested && isEnvName(requested) ? ENV_PROFILES[requested] : ENV_PROFILES[DEFAULT_ENV];
}
