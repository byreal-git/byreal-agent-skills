/**
 * EVM (Mantle) private key storage
 *
 * Kept apart from the Solana keypair: its own file under ~/.config/byreal/evm
 * (dir 700 / file 600) referenced by config.evm_keypair_path. The Solana
 * `wallet reset` removes ~/.config/byreal/keys wholesale, so the EVM key must
 * not live there.
 */

import * as fs from 'node:fs';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import type { Address, Hex } from 'viem';
import { ok, err } from '../core/types.js';
import type { Result, KeySourceInfo } from '../core/types.js';
import { ByrealError, ErrorCodes, invalidKeypairError } from '../core/errors.js';
import {
  BYREAL_EVM_KEYS_DIR,
  BYREAL_EVM_KEY_FILE,
  FILE_PERMISSIONS,
  KEY_SOURCE_LABELS,
} from '../core/constants.js';
import { expandTilde, ensureConfigDir, setFilePermissions, checkFilePermissions } from './security.js';
import { loadConfig, saveConfig } from './config.js';

const EVM_PRIVATE_KEY_RE = /^(0x)?[0-9a-fA-F]{64}$/;

export interface ResolvedEvmAccount {
  account: PrivateKeyAccount;
  /** Lower-case address (matches backend storage) */
  address: Address;
  source: KeySourceInfo;
}

/** True when the input looks like a 32-byte hex EVM private key */
export function looksLikeEvmPrivateKey(input: string): boolean {
  return EVM_PRIVATE_KEY_RE.test(input.trim());
}

/** Normalize `0x` + 64 hex (prefix optional) into a Hex private key */
export function parseEvmPrivateKey(input: string): Result<Hex, ByrealError> {
  const trimmed = input.trim();
  if (!EVM_PRIVATE_KEY_RE.test(trimmed)) {
    return err(invalidKeypairError('Expected an EVM private key: 0x followed by 64 hex characters'));
  }
  const hex = (trimmed.startsWith('0x') ? trimmed : `0x${trimmed}`).toLowerCase() as Hex;
  try {
    privateKeyToAccount(hex);
  } catch (e) {
    return err(invalidKeypairError(`Invalid EVM private key: ${(e as Error).message}`));
  }
  return ok(hex);
}

/** Stored in config in ~ form, like the Solana keypair_path */
export function getEvmKeyPath(): string {
  return `${BYREAL_EVM_KEYS_DIR}/${BYREAL_EVM_KEY_FILE}`;
}

/** Write the key file (600) and point config.evm_keypair_path at it */
export function saveEvmPrivateKey(privateKey: Hex): Result<{ address: Address; keyPath: string }, ByrealError> {
  try {
    ensureConfigDir(BYREAL_EVM_KEYS_DIR);
    const keyPath = getEvmKeyPath();
    fs.writeFileSync(expandTilde(keyPath), JSON.stringify({ privateKey }, null, 2) + '\n', { encoding: 'utf-8', mode: FILE_PERMISSIONS });
    setFilePermissions(keyPath, FILE_PERMISSIONS);

    const configResult = loadConfig();
    if (!configResult.ok) return configResult;
    const config = configResult.value;
    config.evm_keypair_path = keyPath;
    const saveResult = saveConfig(config);
    if (!saveResult.ok) return saveResult;

    const address = privateKeyToAccount(privateKey).address.toLowerCase() as Address;
    return ok({ address, keyPath });
  } catch (e) {
    return err(invalidKeypairError(`Failed to save EVM key: ${(e as Error).message}`));
  }
}

function loadEvmKeyFromFile(filePath: string): Result<Hex, ByrealError> {
  const expanded = expandTilde(filePath);
  if (!fs.existsSync(expanded)) {
    return err(invalidKeypairError('File not found', filePath));
  }

  const permCheck = checkFilePermissions(filePath, FILE_PERMISSIONS);
  if (!permCheck.ok) return permCheck;

  try {
    const parsed = JSON.parse(fs.readFileSync(expanded, 'utf-8')) as { privateKey?: unknown };
    if (typeof parsed.privateKey !== 'string') {
      return err(invalidKeypairError('Expected {"privateKey": "0x…"}', filePath));
    }
    return parseEvmPrivateKey(parsed.privateKey);
  } catch (e) {
    if (e instanceof SyntaxError) return err(invalidKeypairError('Invalid JSON format', filePath));
    return err(invalidKeypairError(`Failed to read: ${(e as Error).message}`, filePath));
  }
}

/** Resolve the configured Mantle signer */
export function resolveEvmAccount(): Result<ResolvedEvmAccount, ByrealError> {
  const configResult = loadConfig();
  if (!configResult.ok) return configResult;

  const keyPath = configResult.value.evm_keypair_path;
  if (!keyPath) return err(evmWalletNotConfiguredError());

  const keyResult = loadEvmKeyFromFile(keyPath);
  if (!keyResult.ok) return keyResult;

  const account = privateKeyToAccount(keyResult.value);
  return ok({
    account,
    address: account.address.toLowerCase() as Address,
    source: { source: 'config', label: KEY_SOURCE_LABELS['config'], path: keyPath },
  });
}

/** Resolve only the Mantle address */
export function resolveEvmAddress(): Result<{ address: Address; source: KeySourceInfo }, ByrealError> {
  const result = resolveEvmAccount();
  if (!result.ok) return result;
  return ok({ address: result.value.address, source: result.value.source });
}

/** Remove the EVM key file and its config entry; the Solana keypair is untouched */
export function deleteEvmKey(): Result<void, ByrealError> {
  const configResult = loadConfig();
  if (!configResult.ok) return configResult;
  const config = configResult.value;

  try {
    const dir = expandTilde(BYREAL_EVM_KEYS_DIR);
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Non-fatal: the config entry is still cleared below
  }

  config.evm_keypair_path = undefined;
  return saveConfig(config);
}

export function evmWalletNotConfiguredError(): ByrealError {
  return new ByrealError({
    code: ErrorCodes.WALLET_NOT_CONFIGURED,
    type: 'AUTH',
    message: 'No Mantle (EVM) wallet configured. Set an EVM private key to get started.',
    suggestions: [
      {
        action: 'set',
        description: 'Set the EVM private key via wallet set',
        command: 'byreal-cli wallet set --chain mantle --private-key "0x<64-hex-private-key>"',
      },
      {
        action: 'setup',
        description: 'Or run interactive setup',
        command: 'byreal-cli setup --chain mantle',
      },
    ],
    retryable: false,
  });
}
