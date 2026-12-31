// Public types of the API kit (CMI's back-office XML API, CC5).
import type { CC5TransportConfig } from '@shared/cc5';
import type { Language } from '@shared/constants/languages';
import type { AccountTypeValue } from '@shared/constants/accountType';
import type { CallbackPaymentLink } from '@shared/callback/fields';

export type { CallbackPaymentLink };

/**
 * Settings of a {@link CMIApiClient}: the API URL, the merchant's ClientId and the
 * API user (`username`, `password`), plus an optional `timeoutMs`, `fetch` and `accountType`.
 */
export interface CMIApiConfig extends CC5TransportConfig {
  /**
   * The store's account type, as in the Standard kit (case-insensitive). It sets which
   * currency payment links and partial refunds may use, checked before calling CMI:
   * - `'inshore'`: MAD only (the default currency is "504");
   * - `'offshore'`: any supported currency except MAD, and `currency` must be given.
   *
   * Left out (or null / "", as in the Standard kit): no currency rule, any supported currency is sent (default "504") and CMI
   * refuses one the store does not accept. Not defaulted to 'inshore', so clients created
   * before this setting existed keep working unchanged.
   */
  accountType?: AccountTypeValue;
  /**
   * The store key, only needed for {@link CMIApiClient.handlePaymentLinkCallback}: CMI signs
   * its callbacks with it. Kept in a private field and never logged. Server only.
   */
  storeKey?: string;
  /**
   * What the answer to a link payment's callback does, as in the Standard kit (case-insensitive):
   * - `'auto'`: CMI is answered ACTION=POSTAUTH and captures the payment at once;
   * - `'manual'` (default): CMI is answered APPROVED and the payment stays pre-authorized,
   *   to capture later with `postAuth()` or release with `void()`.
   */
  confirmationMode?: CMIConfirmationMode | string;
}

/** What every CMI API answer carries. */
export interface CMIApiResponse {
  /** CMI's `Response`: "Approved", "Declined" or "Error". */
  response: string;
  /** CMI's `ProcReturnCode`: "00" approved, "99" gateway error, other values are bank (ISO-8583) codes. */
  procReturnCode: string;
  /** `ErrMsg`: the error text, or for queries "Record(s) found for ...". */
  message?: string;
  /** `Extra.ERRORCODE`, when CMI sends one (e.g. "CORE-2008"). */
  errorCode?: string;
  /** `OrderId` as answered by CMI. */
  orderId?: string;
  /** Every top-level element of the answer, as text. */
  fields: Readonly<Record<string, string>>;
  /** Every child of `<Extra>`, as text. */
  extra: Readonly<Record<string, string>>;
}

/** Answer to a PostAuth, refund (Credit) or Void. */
export interface CMITransactionResult extends CMIApiResponse {
  /** True when CMI answered `Response=Approved` with `ProcReturnCode=00`. */
  approved: boolean;
  transId?: string;
  groupId?: string;
  authCode?: string;
  hostRefNum?: string;
  /** `Extra.SETTLEID`. */
  settleId?: string;
  /** `Extra.TRXDATE`, as sent by CMI ("yyyyMMdd HH:mm:ss", Morocco time). */
  transactionDate?: string;
  /** `Extra.CARDBRAND`, e.g. "VISA". */
  cardBrand?: string;
  /** `Extra.CARDISSUER`. */
  cardIssuer?: string;
}

/**
 * Status of an order transaction, from CMI's TRANS_STAT and CHARGE_TYPE_CD.
 * - `declined` (D), `preauthorized` (A), `captured` (C), `settled` (S)
 * - `refunded` (C or S on a refund line), `voided` (V)
 * - `pending` (PN), `reversal_required` (R), `processing` (NW): not final yet, query again
 * - `error` (ERR) and `cancelled` (CNCL): recurring orders
 * - `unknown`: a code this SDK does not know
 */
export type CMIOrderStatus =
  | 'declined'
  | 'preauthorized'
  | 'captured'
  | 'settled'
  | 'refunded'
  | 'voided'
  | 'pending'
  | 'reversal_required'
  | 'processing'
  | 'error'
  | 'cancelled'
  | 'unknown';

/** One transaction of an order, as reported by the status and history queries. */
export interface CMIOrderTransaction {
  /** Readable status. */
  status: CMIOrderStatus;
  /** CMI's TRANS_STAT code (D, A, C, S, PN, V, R, NW, ERR, CNCL). */
  statusCode: string;
  /** CMI's CHARGE_TYPE_CD: "S" for an authorization/capture, "C" for a refund. */
  chargeType: string;
  /** True when the goods can be shipped (captured or settled payment). */
  shipmentPossible: boolean;
  /** True for a temporary state (pending, reversal required, processing): query again later. */
  transient: boolean;
  /** Authorized amount (ORIG_TRANS_AMT, converted from cents). */
  originalAmount?: number;
  /** Captured amount (CAPTURE_AMT, converted from cents). */
  capturedAmount?: number;
  /** AUTH_DTTM, as sent by CMI ("yyyy-MM-dd HH:mm:ss.S", Morocco time). */
  authorizedAt?: string;
  /** CAPTURE_DTTM, as sent by CMI. */
  capturedAt?: string;
  /** VOID_DTTM (history only), as sent by CMI. */
  voidedAt?: string;
  authCode?: string;
  hostRefNum?: string;
  /** PROC_RET_CD: the bank's return code for this transaction ("00" approved). */
  hostReturnCode?: string;
  transId?: string;
  settleId?: string;
  xid?: string;
  cavv?: string;
  eci?: string;
  mdStatus?: string;
}

/** Answer to an order status query. */
export interface CMIOrderStatusResult extends CMIApiResponse {
  /** True when CMI found the order. */
  found: boolean;
  /**
   * The order's last successful transaction, or its last failed one when none succeeded.
   * Undefined when the order was not found.
   */
  transaction?: CMIOrderTransaction;
  /** Masked card number (Extra.PAN), e.g. "4000 00** **** 0010". */
  maskedPan?: string;
}

/** One line of an order history. */
export interface CMIOrderHistoryEntry extends CMIOrderTransaction {
  /** The TRXn line as sent by CMI. */
  raw: string;
}

/** Answer to an order history query. */
export interface CMIOrderHistoryResult extends CMIApiResponse {
  /** True when CMI found the order. */
  found: boolean;
  /** Every transaction of the order, in CMI's TRX1..TRXn order. */
  transactions: CMIOrderHistoryEntry[];
}

/** A capture of a pre-authorized order. */
export interface CMIPostAuthRequest {
  orderId: string;
  /** Amount to capture. Leave it out to capture the whole authorized amount. */
  amount?: number | string;
}

/** A refund of a captured order. */
export interface CMIRefundRequest {
  orderId: string;
  /** Amount to refund. Leave it out to refund the whole order. Several partial refunds are allowed. */
  amount?: number | string;
  /**
   * Currency of the amount, numeric or alphabetic ("504" or "MAD"). Default "504", except for
   * an offshore account, where it is required. Must match `accountType` when it is set.
   */
  currency?: string;
}

/** A cancellation (Void) of an order: a pre-authorization, capture, sale or refund. */
export interface CMIVoidRequest {
  orderId: string;
}

// ---------------------------------------------------------------- payment links

/** `single`: paid once, for one order. `multiple`: paid many times, by many customers, until it expires. */
export type CMIPaymentLinkType = 'single' | 'multiple';

/**
 * Language of CMI's payment page: one of the Standard kit's languages, as a 2-letter code
 * (e.g. "fr", "en", "ar"). A full name ("French") or upper case ("FR") is accepted too.
 */
export type CMIPaymentLinkLanguage = Language | (string & {});

/** A postal address (`BillTo` / `ShipTo`). Every field is optional. */
export interface CMIPaymentLinkAddress {
  company?: string;
  street1?: string;
  street2?: string;
  street3?: string;
  city?: string;
  /** Region or province. */
  stateProv?: string;
  postalCode?: string;
  /** ISO 3166 numeric country code, e.g. "504" for Morocco. */
  country?: string;
  phone?: string;
  fax?: string;
}

/** The customer the link is for (`Email` and `BillTo`). */
export interface CMIPaymentLinkCustomer extends CMIPaymentLinkAddress {
  /** Required for a single-use link. */
  name?: string;
  /** Required for a single-use link. */
  email?: string;
}

/** One line of the order shown on the payment page (`OrderItem`). */
export interface CMIPaymentLinkItem {
  /** Line identifier (`Id`). Default: its position, from 1. */
  id?: string;
  itemNumber?: string;
  productCode?: string;
  description?: string;
  /** Whole number, default 1. */
  quantity?: number;
  /** Unit price. The line total is quantity × price, computed by the SDK. */
  price: number | string;
}

/** What the customer may change on the payment page. The amount can never be changed. */
export interface CMIPaymentLinkEditable {
  name?: boolean;
  email?: boolean;
  phone?: boolean;
  address?: boolean;
  itemId?: boolean;
  itemDescription?: boolean;
}

interface CMIPaymentLinkRequestBase {
  /** The amount to pay, rounded to the cent. The customer cannot change it. */
  amount: number | string;
  /**
   * ISO 4217 code or numeric code. Default "504" (MAD), except for an offshore account, where it
   * is required. With `accountType` set: MAD only (inshore) or anything but MAD (offshore).
   */
  currency?: string;
  /** How long the link can be paid. Default: the store's setting at CMI. */
  expiresIn?: { value: number; unit: 'days' | 'weeks' | 'months' };
  language?: CMIPaymentLinkLanguage;
  customer?: CMIPaymentLinkCustomer;
  /** Shipping address (`ShipTo`). */
  shipping?: CMIPaymentLinkAddress & { name?: string };
  /** Order lines, at most 100. */
  items?: CMIPaymentLinkItem[];
  editable?: CMIPaymentLinkEditable;
  /**
   * Page the customer's browser returns to after a successful payment (`PAYMENTLINKOKURL`).
   * https:// (plain http only for localhost), up to 255 characters. Only for display: the
   * payment result comes from CMI's callback or `orderStatus()`, never from this redirect.
   */
  okUrl?: string;
  /** Page the customer's browser returns to after a failed payment (`PAYMENTLINKFAILURL`). Same rules as `okUrl`. */
  failUrl?: string;
  /**
   * Address CMI's server calls with the payment result (`PAYMENTLINKCALLBACKURL`). Optional:
   * without it, CMI calls the callback address configured on your store.
   * An https:// address (plain http only for localhost, as in the Standard kit), up to 255 characters.
   *
   * Your responsibility: CMI posts the result there signed with your store's storeKey.
   * Before marking anything paid, verify that hash and compare the amount and the order with
   * your own records, answer CMI as it expects, and process each payment only once.
   */
  callbackUrl?: string;
}

/** A link paid once, for one order. */
export interface CMISinglePaymentLinkRequest extends CMIPaymentLinkRequestBase {
  type: 'single';
  /** A new order ID for each link (up to 64 characters): used to track it with `orderStatus()`. */
  orderId: string;
  customer: CMIPaymentLinkCustomer & { name: string; email: string };
}

/** A link paid many times until it expires (donations, fees, tickets). */
export interface CMIMultiplePaymentLinkRequest extends CMIPaymentLinkRequestBase {
  type: 'multiple';
  /** Ignored: a multiple-use link has no order ID, and none is sent to CMI. */
  orderId?: string;
}

/** Request of {@link CMIApiClient.createPaymentLink}. */
export type CMIPaymentLinkRequest = CMISinglePaymentLinkRequest | CMIMultiplePaymentLinkRequest;

/** Answer to `createPaymentLink()`. */
export interface CMIPaymentLinkResult extends CMIApiResponse {
  /** True when CMI created the link (`Response=Approved`, `ProcReturnCode=00`) and it passed the SDK's checks. */
  created: boolean;
  type: CMIPaymentLinkType;
  /** The link to send to the customer: https, on CMI's host. */
  url?: string;
  /** `PAYMENTLINKTOKEN`: identifies the link. Store it with the order. */
  token?: string;
  /** `PAYMENTLINKEXPIRATIONDATE` as CMI wrote it ("dd/MM/yyyy HH:mm:ss.SSS", Morocco time). */
  expiresAt?: string;
}

/** `'auto'`: an approved link payment is captured at once (CMI is answered ACTION=POSTAUTH). `'manual'`: it stays pre-authorized (APPROVED). */
export type CMIConfirmationMode = 'auto' | 'manual';

/** The payment a link callback reports. Amounts are in the currency's units (e.g. 350.5). */
export interface CMILinkPayment {
  /** CMI's `oid`: your order ID for a single-use link, one CMI creates for each payment of a multiple-use link. */
  orderId?: string;
  amount: number;
  /** Numeric currency code, e.g. "504". */
  currency?: string;
  transactionId?: string;
  /** `ProcReturnCode`: "00" approved, other values are refusals. */
  returnCode: string;
  response?: string;
  authCode?: string;
  hostRefNum?: string;
  transactionDate?: string;
  /** Masked card number, e.g. "4000 00** **** 0010". Customer data: do not log it. */
  maskedPan?: string;
  errorMessage?: string;
  errorCode?: string;
  /** The link this payment came from: its token (as returned by createPaymentLink) and type. */
  paymentLink?: CallbackPaymentLink;
}

export interface CMIPaymentLinkCallbackOptions {
  /**
   * Checks the payment against your records before CMI is answered: the link or order exists,
   * the amount and currency match, and it was not already processed. Return true to accept.
   * Required with confirmationMode 'auto'. A false, a throw or a rejected promise gives FAILURE.
   */
  validateOrder?: (payment: CMILinkPayment) => boolean | Promise<boolean>;
  /**
   * Runs for an authentic, approved payment that validateOrder accepted (`status: 'paid'`),
   * after CMI was answered when an adapter handles the route. Update your records here.
   * Errors are logged and never change the answer to CMI.
   */
  onSuccess?: (result: CMIPaymentLinkCallbackResult) => void | Promise<void>;
  /** Runs for every other callback: declined, rejected by validateOrder, or invalid. */
  onFailure?: (result: CMIPaymentLinkCallbackResult) => void | Promise<void>;
}

export interface CMIPaymentLinkCallbackResult {
  /** The text to answer CMI with, as text/plain: "ACTION=POSTAUTH", "APPROVED" or "FAILURE". */
  response: 'ACTION=POSTAUTH' | 'APPROVED' | 'FAILURE';
  /**
   * - `paid`: authentic, approved and accepted by validateOrder;
   * - `declined`: authentic, but the bank refused the payment (answered "FAILURE");
   * - `rejected`: authentic and approved, but validateOrder refused it;
   * - `invalid`: missing or wrong hash, or unreadable fields (nothing in it can be trusted).
   */
  status: 'paid' | 'declined' | 'rejected' | 'invalid';
  /** The hash matched the storeKey: the fields come from CMI. */
  verified: boolean;
  /** True only for `status: 'paid'`. */
  paid: boolean;
  message: string;
  /** The payment's details, when the callback is authentic. */
  payment?: CMILinkPayment;
}
