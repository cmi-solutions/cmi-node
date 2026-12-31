// src/shared/callback/fields.ts
//
// Reading CMI's callback fields, shared by the Standard kit and the API kit.

import { HashUtil } from '@shared/hash/hash.util';

/** What a framework gives for a urlencoded body: a plain object, URLSearchParams or FormData. */
export type CallbackInput = Record<string, unknown> | URLSearchParams | FormData;

/**
 * Copies the callback fields as text, in a null-prototype object (so "__proto__" stays an
 * ordinary field). A repeated field keeps its last value, like PHP's $_POST, which is what
 * CMI's hash covers. A file in a FormData counts as an empty value.
 */
export function callbackFieldsOf(input: CallbackInput): Record<string, string> {
  const fields: Record<string, string> = Object.create(null);
  if (typeof URLSearchParams !== 'undefined' && input instanceof URLSearchParams) {
    input.forEach((value, key) => {
      fields[key] = value;
    });
    return fields;
  }
  if (typeof FormData !== 'undefined' && input instanceof FormData) {
    input.forEach((value, key) => {
      fields[key] = typeof value === 'string' ? value : '';
    });
    return fields;
  }
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('The callback fields must be an object, URLSearchParams or FormData.');
  }
  for (const key of Object.keys(input)) {
    fields[key] = HashUtil.toFieldString((input as Record<string, unknown>)[key]);
  }
  return fields;
}

/** First non-empty value among several spellings of a field. */
export function fieldOf(fields: Record<string, string>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = fields[key];
    if (value !== undefined && value !== '') return value;
  }
  return undefined;
}

/** The payment link a callback belongs to, when it comes from a link payment. */
export interface CallbackPaymentLink {
  /** The link's token (CMI's `PAYMENTLINKTOKEN`), as returned by `createPaymentLink()`. */
  token: string;
  /** `'single'` or `'multiple'`, when CMI says which (`PAYMENTLINKTYPE`). */
  type?: 'single' | 'multiple';
}

/**
 * Link types as CMI writes them. In a link payment's callback CMI sends
 * `linkType=SPL` for a single-use link and `linkType=MPL` for a multiple-use one
 * (seen on CMI's test server, 2026-12-31);
 * the long names are those of the link creation request and answer.
 */
const LINK_TYPES: Record<string, 'single' | 'multiple'> = {
  SINGLE_LINK_PAYMENT: 'single',
  MULTIPLE_LINK_PAYMENT: 'multiple',
  SPL: 'single',
  MPL: 'multiple',
};

/**
 * Finds the payment link fields of a callback, whatever their prefix or case
 * ("EXTRA.PAYMENTLINKTOKEN", "PAYMENTLINKTOKEN", ...). Undefined for a payment that does
 * not come from a link.
 */
export function paymentLinkOf(fields: Record<string, string>): CallbackPaymentLink | undefined {
  let token: string | undefined;
  let type: 'single' | 'multiple' | undefined;
  for (const key of Object.keys(fields)) {
    const upper = key.toUpperCase();
    const value = fields[key].trim();
    if (value === '') continue;
    if (upper.endsWith('PAYMENTLINKTOKEN')) token = value;
    else if (upper.endsWith('PAYMENTLINKTYPE') || upper === 'LINKTYPE') {
      type = LINK_TYPES[value.toUpperCase()] ?? type;
    }
  }
  if (token === undefined) return undefined;
  return type === undefined ? { token } : { token, type };
}
