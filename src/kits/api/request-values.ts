// src/kits/api/request-values.ts
// Checks shared by the API kit's operations: order IDs, amounts, account type and currency.

import { requireText } from '@shared/cc5';
import { formatAmount } from '@shared/formatting/amount.util';
import { SUPPORTED_ACCOUNT_TYPES, isSupportedAccountType, type AccountTypeValue } from '@shared/constants/accountType';
import { isMoroccanDirham, normalizeCurrency } from '@shared/constants/currencies';

export const MAX_ORDER_ID_LENGTH = 64;

/** A required order ID: trimmed, 1 to 64 characters, no control characters. */
export const orderIdOf = (value: unknown): string => requireText(value, 'orderId', MAX_ORDER_ID_LENGTH);

/** An amount rounded to the cent ("125.6578" -> "125.66"), which must be greater than 0. */
export function positiveAmount(value: number | string, operation: string): string {
  const amount = formatAmount(value);
  if (amount.startsWith('-') || /^0+\.00$/.test(amount)) {
    throw new Error(`The ${operation} amount must be greater than 0 (got "${value}").`);
  }
  return amount;
}

/**
 * Checks the `accountType` setting like the Standard kit (case-insensitive).
 * Left out, null or "" (not set, as in the Standard kit): undefined, and no currency rule applies.
 */
export function accountTypeOf(value: unknown): AccountTypeValue | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || !isSupportedAccountType(value)) {
    throw new Error(
      `Unsupported account type: "${String(value)}". Supported types: ${SUPPORTED_ACCOUNT_TYPES.join(', ')}`,
    );
  }
  return value.toLowerCase() as AccountTypeValue;
}

/**
 * The numeric currency of an operation, with the Standard kit's account type rule:
 * - inshore: MAD only (default "504");
 * - offshore: a currency other than MAD, which must be given (there is no default);
 * - no account type: any supported currency (default "504"), and CMI decides.
 */
export function currencyFor(value: unknown, accountType: AccountTypeValue | undefined, operation: string): string {
  if (value === undefined || value === null) {
    if (accountType === 'offshore') {
      throw new Error(
        `currency is required for an offshore account: give the ${operation} currency (MAD is not accepted).`,
      );
    }
    return '504';
  }
  const currency =
    typeof value === 'string' || typeof value === 'number' ? normalizeCurrency(String(value).trim()) : undefined;
  if (!currency) {
    throw new Error(
      `Unsupported currency: ${String(value)}. Must be a valid currency code (e.g., "MAD") or numeric code (e.g., "504"). Check the supported currencies list.`,
    );
  }
  const isMAD = isMoroccanDirham(currency);
  if (accountType === 'inshore' && !isMAD) {
    throw new Error('Inshore accounts only accept MAD as the processing currency.\nUse currency: "504" or "MAD".');
  }
  if (accountType === 'offshore' && isMAD) {
    throw new Error('Offshore accounts cannot use MAD as processing currency.');
  }
  return currency;
}
