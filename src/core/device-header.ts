import { createHash } from 'node:crypto';

/** Public format marker shared with the SDK and CDN rules. */
export const DEVICE_ID_MARKER = 'aa762d';

/** Derive a stable 7-6-6 header value without changing the stored identity. */
export function formatDeviceHeader(identity: string): string {
  const suffix = createHash('sha256').update(identity).digest('hex').slice(0, 13);
  const marker = DEVICE_ID_MARKER;
  return `${suffix.slice(0, 7)}-${marker}-${suffix.slice(7)}`;
}
