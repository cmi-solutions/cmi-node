// src/kits/api/payment-link.ts
//
// Payment links (CMI "Pay by link" / "Pay by mail"): an API PreAuth whose <Extra>
// asks CMI for a link instead of charging a card. CMI answers with the link's URL,
// its token and its expiry date; the customer pays on CMI's own page.
//
// Choices made for this SDK:
// - The amount is fixed: the request always sends PAYMENTLINKAMOUNT_EDITABLE=false,
//   and the customer can never change what they pay.
// - The callback address (callbackUrl) is optional: without it, CMI calls the one
//   configured on the merchant's store. When the merchant sends one, checking what CMI
//   posts there (its hash, the amount) is the merchant's responsibility.
// - The success and failure pages (okUrl, failUrl) are optional too.
// - A multiple-use link never carries an OrderId: one given for it is ignored.
// - Every other field is checked as the Standard kit checks it (lengths, e-mail, phone,
//   URLs, language, currency and the account type's currency rule, non-empty when given), and free text loses < > ' " as there.
//   The amount takes the Standard kit's digits-only format, but must only be greater than 0.

import type { CC5Node, CC5Response } from '@shared/cc5';
import { requireText } from '@shared/cc5';
import { normalizeLanguage } from '@shared/constants/languages';
import { Validator } from '@shared/validation/validator';
import { formatAmount } from '@shared/formatting/amount.util';
import { currencyFor, orderIdOf } from './request-values';
import type { AccountTypeValue } from '@shared/constants/accountType';
import type { CMIPaymentLinkAddress, CMIPaymentLinkItem, CMIPaymentLinkRequest, CMIPaymentLinkType } from './api.types';

const LINK_TYPES: Readonly<Record<CMIPaymentLinkType, string>> = {
  single: 'SINGLE_LINK_PAYMENT',
  multiple: 'MULTIPLE_LINK_PAYMENT',
};
const EXPIRY_UNITS: Readonly<Record<string, string>> = {
  days: 'D',
  weeks: 'W',
  months: 'M',
};
const MAX_EXPIRY = 9999;
const MAX_ITEMS = 100;
const MAX_QUANTITY = 99_999;

class FieldValidator extends Validator {
  static email(value: string): boolean {
    return this.isValidEmail(value);
  }
  static phone(value: string): boolean {
    return this.isPhoneNumber(value);
  }
  /** Same rule as the Standard kit's okUrl / failUrl: http, https or an app deeplink, never javascript:, data:... */
  static redirectUrl(value: string): boolean {
    return this.isValidRedirectUrl(value);
  }
  static httpUrl(value: string): boolean {
    return this.isValidUrl(value) && this.hasHttpProtocol(value);
  }
  static secureUrl(value: string): boolean {
    return this.isSecureOrLocalUrl(value);
  }
}

/**
 * A free-text value (name, address, item text), cleaned like the Standard kit's
 * SanitizationUtil.sanitizeString: the characters < > ' " are removed. A value left empty
 * by the cleaning is not sent.
 */
function freeText(value: unknown, name: string, maxLength: number): string | undefined {
  const text = optionalText(value, name, maxLength);
  if (text === undefined) return undefined;
  const cleaned = text.replace(/[<>'"]/g, '').trim();
  return cleaned === '' ? undefined : cleaned;
}

/** The Standard kit's amount format: digits, with at most one decimal point. No sign, spaces or commas. */
const AMOUNT_FORMAT = /^-?\d*\.?\d+$/;

/**
 * An amount, checked like the Standard kit's (digits only) but greater than 0, then rounded
 * half-up to the cent. A value that rounds to 0.00 is refused.
 */
function amountOf(value: unknown, label: string): string {
  if (value === undefined || value === null || value === '') throw new Error(`${label} is required.`);
  let text: string;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`${label} must be a finite number (got ${value}).`);
    text = String(value);
  } else if (typeof value === 'string') {
    text = value.trim();
  } else {
    throw new Error(`${label} must be a number or a string of digits, e.g. 350 or "350.50".`);
  }
  if (!AMOUNT_FORMAT.test(text)) {
    throw new Error(
      `Invalid ${label} format: "${String(value)}". Use digits and at most one ".", e.g. "350" or "350.50".`,
    );
  }
  if (!(Number(text) > 0)) throw new Error(`${label} must be greater than 0 (got "${String(value)}").`);
  const amount = formatAmount(text);
  if (/^0+\.00$/.test(amount)) {
    throw new Error(`${label} must be at least 0.01: "${String(value)}" rounds to ${amount}.`);
  }
  return amount;
}

/**
 * callbackUrl: the Standard kit's rule for its callbackUrl, a valid http/https URL that
 * uses https:// (plain http only for localhost).
 */
function callbackUrlOf(value: unknown): string | undefined {
  const text = optionalText(value, 'callbackUrl', 255);
  if (text === undefined) return undefined;
  if (!FieldValidator.httpUrl(text)) {
    throw new Error(`Invalid callbackUrl: ${text} or missing http/https protocol`);
  }
  if (!FieldValidator.secureUrl(text)) {
    throw new Error(`callbackUrl must use https:// (got ${text}). Plain http is only allowed for localhost.`);
  }
  return text;
}

/** okUrl / failUrl: where CMI sends the customer's browser. Same rule as the Standard kit. */
function pageUrl(value: unknown, name: string): string | undefined {
  const text = optionalText(value, name, 255);
  if (text !== undefined && !FieldValidator.redirectUrl(text)) {
    throw new Error(
      `${name} must be a valid http/https URL or a mobile deeplink (e.g., myapp://success), got "${text}".`,
    );
  }
  return text;
}

/**
 * An optional text value, as in the Standard kit: left out (undefined or null) means "not
 * sent"; when given, it must be a non-empty string within its length, with no control characters.
 */
function optionalText(value: unknown, name: string, maxLength: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${name} must be a non-empty string when given (leave it out instead).`);
  }
  return requireText(value, name, maxLength);
}

function optionalBoolean(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw new Error(`${name} must be true or false.`);
  return value ? 'true' : 'false';
}

/**
 * An optional object, copied with its own enumerable fields only: values inherited from a
 * prototype (or set through "__proto__" in parsed JSON) are never read.
 */
function plainObject(value: unknown, name: string): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${name} must be an object.`);
  const own: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(value)) {
    if (key !== '__proto__') own[key] = (value as Record<string, unknown>)[key];
  }
  return own;
}

function email(value: unknown, name: string): string | undefined {
  const text = optionalText(value, name, 64);
  if (text !== undefined && !FieldValidator.email(text)) throw new Error(`${name} is not a valid e-mail address.`);
  // Lowercased, as the Standard kit does.
  return text?.toLowerCase();
}

function phone(value: unknown, name: string): string | undefined {
  const text = optionalText(value, name, 32);
  if (text !== undefined && !FieldValidator.phone(text)) {
    throw new Error(`${name} is not a valid phone number (digits, spaces, dashes, parentheses and a leading +).`);
  }
  return text;
}

/** Country code, 3 characters at most as in the Standard kit (CMI's samples use "504" for Morocco). */
function country(value: unknown, name: string): string | undefined {
  return freeText(value, name, 3);
}

/** Adds [tag, value] when the value is set. */
function push(target: Array<[string, CC5Node]>, tag: string, value: string | undefined): void {
  if (value !== undefined) target.push([tag, value]);
}

/** BillTo / ShipTo: the name, then the address fields, in CMI's order. */
function address(
  name: string | undefined,
  input: CMIPaymentLinkAddress | undefined,
  prefix: string,
): Array<[string, CC5Node]> {
  const a = plainObject(input, prefix) ?? {};
  const out: Array<[string, CC5Node]> = [];
  push(out, 'Name', name);
  push(out, 'Company', freeText(a.company, `${prefix}.company`, 255));
  push(out, 'Street1', freeText(a.street1, `${prefix}.street1`, 255));
  push(out, 'Street2', freeText(a.street2, `${prefix}.street2`, 255));
  push(out, 'Street3', freeText(a.street3, `${prefix}.street3`, 255));
  push(out, 'City', freeText(a.city, `${prefix}.city`, 64));
  push(out, 'StateProv', freeText(a.stateProv, `${prefix}.stateProv`, 32));
  push(out, 'PostalCode', freeText(a.postalCode, `${prefix}.postalCode`, 32));
  push(out, 'Country', country(a.country, `${prefix}.country`));
  push(out, 'TelVoice', phone(a.phone, `${prefix}.phone`));
  push(out, 'TelFax', phone(a.fax, `${prefix}.fax`));
  return out;
}

/** "12.50" -> 1250n */
const toCents = (amount: string): bigint => BigInt(amount.replace('.', ''));
const fromCents = (cents: bigint): string => `${cents / 100n}.${(cents % 100n).toString().padStart(2, '0')}`;

function orderItems(input: unknown): Array<[string, CC5Node]> | undefined {
  if (input === undefined) return undefined;
  if (!Array.isArray(input)) throw new Error('items must be an array.');
  if (input.length === 0) return undefined;
  if (input.length > MAX_ITEMS) throw new Error(`items can hold at most ${MAX_ITEMS} lines.`);
  return input.map((raw: unknown, index): [string, CC5Node] => {
    const name = `items[${index}]`;
    const item = plainObject(raw, name) as Partial<CMIPaymentLinkItem> | undefined;
    if (!item) throw new Error(`${name} must be an object.`);
    const quantity = item.quantity ?? 1;
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) {
      throw new Error(`${name}.quantity must be a whole number between 1 and ${MAX_QUANTITY}.`);
    }
    if (item.price === undefined) throw new Error(`${name}.price is required.`);
    const price = amountOf(item.price, `${name}.price`);
    const out: Array<[string, CC5Node]> = [];
    push(out, 'ItemNumber', freeText(item.itemNumber, `${name}.itemNumber`, 128));
    push(out, 'ProductCode', freeText(item.productCode, `${name}.productCode`, 64));
    out.push(['Qty', String(quantity)]);
    push(out, 'Desc', freeText(item.description, `${name}.description`, 128));
    out.push(['Id', freeText(item.id, `${name}.id`, 128) ?? String(index + 1)]);
    out.push(['Price', price], ['Total', fromCents(toCents(price) * BigInt(quantity))]);
    return ['OrderItem', out];
  });
}

/** What {@link buildPaymentLinkRequest} returns: the elements to send, and the order ID for the logs. */
export interface PaymentLinkRequestElements {
  type: CMIPaymentLinkType;
  /** The OrderId sent (single-use links only). */
  orderId?: string;
  elements: Array<[string, CC5Node]>;
}

/**
 * Checks a payment link request and turns it into CC5 elements (after the credentials).
 * Throws an Error that names the wrong field; nothing is sent in that case.
 */
export function buildPaymentLinkRequest(
  request: CMIPaymentLinkRequest,
  accountType?: AccountTypeValue,
): PaymentLinkRequestElements {
  const input = plainObject(request, 'The payment link request') as Record<string, unknown> | undefined;
  if (!input) throw new Error('The payment link request is required.');

  const type = input.type;
  if (type !== 'single' && type !== 'multiple') {
    throw new Error('type must be "single" (paid once) or "multiple" (paid many times until it expires).');
  }
  if ('amountEditable' in input) {
    // Not part of this SDK's payment links: refused rather than silently dropped.
    throw new Error('Payment links have a fixed amount: amountEditable is not accepted.');
  }
  const callbackUrl = callbackUrlOf(input.callbackUrl);
  const okUrl = pageUrl(input.okUrl, 'okUrl');
  const failUrl = pageUrl(input.failUrl, 'failUrl');

  // A multiple-use link is paid by many people: CMI does not accept an OrderId for it,
  // so one passed here is ignored and never sent.
  const orderId = type === 'single' ? orderIdOf(input.orderId) : undefined;

  const amount = amountOf(input.amount, 'amount');
  const currency = currencyFor(input.currency, accountType, 'payment link');

  const customer = plainObject(input.customer, 'customer') ?? {};
  const customerName = freeText(customer.name, 'customer.name', 255);
  const customerEmail = email(customer.email, 'customer.email');
  if (type === 'single' && (customerName === undefined || customerEmail === undefined)) {
    throw new Error('A single-use link needs customer.name and customer.email.');
  }
  const shipping = plainObject(input.shipping, 'shipping');

  let expiry: [string, string] | undefined;
  if (input.expiresIn !== undefined) {
    const e = plainObject(input.expiresIn, 'expiresIn') ?? {};
    const value = e.value;
    if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > MAX_EXPIRY) {
      throw new Error(`expiresIn.value must be a whole number between 1 and ${MAX_EXPIRY}.`);
    }
    // Own keys only, so "__proto__" or "constructor" can never pass as a unit.
    if (typeof e.unit !== 'string' || !Object.hasOwn(EXPIRY_UNITS, e.unit)) {
      throw new Error('expiresIn.unit must be "days", "weeks" or "months".');
    }
    expiry = [String(value), EXPIRY_UNITS[e.unit]];
  }

  // The Standard kit's languages: a 2-letter code ("fr", "EN") or a full name ("French").
  let language: string | undefined;
  if (input.language !== undefined) {
    language = typeof input.language === 'string' ? normalizeLanguage(input.language) : undefined;
    if (!language) {
      throw new Error(`Unsupported language: ${String(input.language)}. Check the supported languages list.`);
    }
  }

  const editable = plainObject(input.editable, 'editable') ?? {};
  if ('amount' in editable) throw new Error('The amount of a payment link can never be made editable.');

  const elements: Array<[string, CC5Node]> = [['Type', 'PreAuth']];
  push(elements, 'OrderId', orderId);
  elements.push(['Total', amount], ['Currency', currency]);
  push(elements, 'Email', customerEmail);
  const billTo = address(customerName, customer as CMIPaymentLinkAddress, 'customer');
  if (billTo.length > 0) elements.push(['BillTo', billTo]);
  if (shipping) {
    const shipTo = address(
      freeText(shipping.name, 'shipping.name', 255),
      shipping as CMIPaymentLinkAddress,
      'shipping',
    );
    if (shipTo.length > 0) elements.push(['ShipTo', shipTo]);
  }
  const items = orderItems(input.items);
  if (items) elements.push(['OrderItemList', items]);

  const extra: Array<[string, CC5Node]> = [
    ['PAYMENTLINKTYPE', LINK_TYPES[type]],
    // Always sent, so a store whose default lets the customer change the amount still gets a fixed one.
    ['PAYMENTLINKAMOUNT_EDITABLE', 'false'],
  ];
  if (expiry) extra.push(['PAYMENTLINKEXPIRY', expiry[0]], ['PAYMENTLINKEXPIRYUNIT', expiry[1]]);
  push(extra, 'PAYMENTLINKLANGUAGE', language);
  push(extra, 'PAYMENTLINKCUSTOMERNAMEEDITABLE', optionalBoolean(editable.name, 'editable.name'));
  push(extra, 'PAYMENTLINKCUSTOMEREMAILEDITABLE', optionalBoolean(editable.email, 'editable.email'));
  push(extra, 'PAYMENTLINKCUSTOMERPHONEEDITABLE', optionalBoolean(editable.phone, 'editable.phone'));
  push(extra, 'PAYMENTLINKADDRESS_EDITABLE', optionalBoolean(editable.address, 'editable.address'));
  push(extra, 'PAYMENTLINKITEMIDEDITABLE', optionalBoolean(editable.itemId, 'editable.itemId'));
  push(
    extra,
    'PAYMENTLINKITEMDESCRIPTIONEDITABLE',
    optionalBoolean(editable.itemDescription, 'editable.itemDescription'),
  );
  push(extra, 'PAYMENTLINKCALLBACKURL', callbackUrl);
  push(extra, 'PAYMENTLINKOKURL', okUrl);
  push(extra, 'PAYMENTLINKFAILURL', failUrl);
  elements.push(['Extra', extra]);

  return { type, orderId, elements };
}

/** Why a link CMI approved is not handed over. */
export type PaymentLinkCheck = { ok: true; url: string; token?: string } | { ok: false; reason: string };

/**
 * Reads the link of an approved answer and checks it before it is given to the merchant,
 * who sends it to a customer: it must be an https:// address on CMI's API host
 * (the same host as `apiUrl`), with no user name or password in it.
 */
export function checkPaymentLink(answer: CC5Response, apiUrl: string, type: CMIPaymentLinkType): PaymentLinkCheck {
  // CMI repeats the link type in its answer: a different one means the answer is not for this request.
  const answeredType = (answer.extra.PAYMENTLINKTYPE ?? '').trim();
  if (answeredType !== '' && answeredType !== LINK_TYPES[type]) {
    return { ok: false, reason: `CMI answered a ${answeredType} link, but a ${LINK_TYPES[type]} link was asked for` };
  }
  const raw = (answer.extra.PAYMENTLINKURL ?? '').trim();
  const token = (answer.extra.PAYMENTLINKTOKEN ?? '').trim() || undefined;
  if (raw === '')
    return {
      ok: false,
      reason: 'CMI approved the request but sent no PAYMENTLINKURL',
    };
  let link: URL;
  let api: URL;
  try {
    link = new URL(raw);
    api = new URL(apiUrl);
  } catch {
    return { ok: false, reason: 'PAYMENTLINKURL is not a valid URL' };
  }
  // Same origin as apiUrl: same scheme, host and port. apiUrl is https (plain http only
  // for a local test server), so the link is https on CMI's own host.
  if (link.protocol !== 'https:' && link.protocol !== 'http:') {
    return {
      ok: false,
      reason: `PAYMENTLINKURL must use https:// (got "${link.protocol}")`,
    };
  }
  if (link.origin !== api.origin) {
    return {
      ok: false,
      reason: `PAYMENTLINKURL points to "${link.origin}", not to CMI's API address "${api.origin}"`,
    };
  }
  if (link.username !== '' || link.password !== '') {
    return {
      ok: false,
      reason: 'PAYMENTLINKURL contains a user name or password',
    };
  }
  if (token !== undefined && link.searchParams.has('token') && link.searchParams.get('token') !== token) {
    return {
      ok: false,
      reason: 'PAYMENTLINKURL carries a different token than PAYMENTLINKTOKEN',
    };
  }
  return { ok: true, url: link.toString(), token };
}
