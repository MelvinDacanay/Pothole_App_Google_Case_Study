/** Shared by the account gate and the server; old confirmations are not upgraded silently. */
export const CONSENT_VERSION = '2026-11-30-v5-location-agreement';

export function consentAccepted(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return v.ageConfirmed === true && v.termsAccepted === true && v.version === CONSENT_VERSION;
}
