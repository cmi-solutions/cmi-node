// src/kits/api/CMIApiClient.ts
//
// API kit: CMI's back-office XML API (CC5): capture (PostAuth), refund (Credit),
// void, order status, order history and payment links. Server-only: it holds the API password.

import { CC5Transport, CMIApiError, type CC5Node, type CC5Response } from '@shared/cc5';
import type { AccountTypeValue } from '@shared/constants/accountType';
import { assertServerRuntime } from '@shared/security/runtime-guard.util';
import { SecretString } from '@shared/security/secret-string.util';
import type { CallbackInput } from '@shared/callback/fields';
import type {
  CMIApiConfig,
  CMIApiResponse,
  CMITransactionResult,
  CMIOrderStatusResult,
  CMIOrderHistoryResult,
  CMIPostAuthRequest,
  CMIRefundRequest,
  CMIVoidRequest,
  CMIPaymentLinkRequest,
  CMIPaymentLinkResult,
  CMIConfirmationMode,
  CMIPaymentLinkCallbackOptions,
  CMIPaymentLinkCallbackResult,
} from './api.types';
import {
  historyLines,
  parseHistoryLine,
  parseOrderStatusText,
  transactionFromStatusFields,
} from './order-status';
import { buildPaymentLinkRequest, checkPaymentLink } from './payment-link';
import { accountTypeOf, currencyFor, orderIdOf, positiveAmount } from './request-values';
import { confirmationModeOf, PaymentLinkCallbackHandler } from './payment-link-callback';

const optional = (value: string | undefined): string | undefined => (value ? value : undefined);

/**
 * CMI back-office API client (API kit).
 *
 * Uses an API user (name + password created in CMI's back office), not the storeKey:
 * it is independent from the Standard kit's {@link CMIPaymentGateway}. Run it on your
 * server only.
 *
 * Every operation sends one request and never retries. A refused operation is a
 * result (`approved: false`); a {@link CMIApiError} means no usable answer came back.
 * After a CMIApiError on postAuth, refund or void, CMI may still have done it: call
 * `orderStatus()` (or `orderHistory()`) before sending it again.
 *
 * @example
 * ```ts
 * const api = new CMIApiClient({
 *   apiUrl: process.env.CMI_API_URL!,
 *   clientId: process.env.CMI_CLIENT_ID!,
 *   username: process.env.CMI_API_USER!,
 *   password: process.env.CMI_API_PASSWORD!,
 * });
 *
 * const status = await api.orderStatus('ORDER-123');
 * if (status.transaction?.status === 'preauthorized') {
 *   const capture = await api.postAuth({ orderId: 'ORDER-123' });
 *   if (!capture.approved) console.error(capture.procReturnCode, capture.message);
 * }
 * ```
 */
export class CMIApiClient {
  readonly #transport: CC5Transport;
  readonly #accountType: AccountTypeValue | undefined;
  readonly #storeKey: SecretString | undefined;
  readonly #confirmationMode: CMIConfirmationMode;

  constructor(config: CMIApiConfig) {
    assertServerRuntime();
    this.#transport = new CC5Transport(config);
    this.#accountType = accountTypeOf(config.accountType);
    const storeKey: unknown = config.storeKey;
    if (storeKey !== undefined && storeKey !== null && storeKey !== '') {
      if (typeof storeKey !== 'string' || storeKey.trim() === '') {
        throw new Error('storeKey must be a non-empty string when given.');
      }
      this.#storeKey = new SecretString(storeKey);
    }
    this.#confirmationMode = confirmationModeOf(config.confirmationMode);
  }

  /** The confirmation mode used to answer link callbacks: 'auto' or 'manual'. */
  getConfirmationMode(): CMIConfirmationMode {
    return this.#confirmationMode;
  }

  /**
   * Builds the handler for CMI's callback after a payment link is paid. The framework
   * adapters call it for you: pass the client itself to the same adapter as the Standard kit's.
   * Needs `storeKey` in the client's settings, and `validateOrder` when confirmationMode is 'auto'
   * (a wrong setup throws here, when the route is created).
   *
   * @example
   * ```ts
   * import { createExpressMiddleware } from 'cmi-node/express';
   *
   * app.post('/cmi/link-callback', express.urlencoded({ extended: false }), createExpressMiddleware(api, {
   *   validateOrder: async (payment) => isExpectedPayment(payment),
   *   onSuccess: async (result) => { await markPaid(result.payment!); },
   * }));
   * ```
   */
  createCallbackHandler(options?: CMIPaymentLinkCallbackOptions): PaymentLinkCallbackHandler {
    return new PaymentLinkCallbackHandler(this.#storeKey, this.#confirmationMode, options);
  }

  /**
   * Verifies CMI's callback after a payment link is paid (single-use or multiple-use) and
   * returns the text to answer CMI with, for a route you write yourself (otherwise use an
   * adapter: see {@link createCallbackHandler}). Needs `storeKey` in the client's settings.
   *
   * - Approved and accepted by `validateOrder`: "ACTION=POSTAUTH" ('auto': CMI captures it)
   *   or "APPROVED" ('manual': it stays pre-authorized).
   * - Declined by the bank, wrong hash, or refused by `validateOrder`: "FAILURE" (nothing is captured).
   *   `status` tells them apart: 'declined', 'invalid' or 'rejected'.
   *
   * Pass the urlencoded fields as parsed by your framework (object, URLSearchParams or
   * FormData), send `result.response` as text/plain with status 200, then update your
   * records when `result.paid` is true (or in `onSuccess`, which runs before this resolves).
   * CMI may send the same callback again: process each payment once (check it in `validateOrder`).
   *
   * @example
   * ```ts
   * const result = await api.handlePaymentLinkCallback(await request.formData(), {
   *   validateOrder: async (payment) => {
   *     const link = await db.findLinkByToken(payment.paymentLink?.token);
   *     return !!link && !link.paid && link.amount === payment.amount && link.currency === payment.currency;
   *   },
   * });
   * return new Response(result.response, { headers: { 'Content-Type': 'text/plain' } });
   * ```
   */
  async handlePaymentLinkCallback(
    fields: CallbackInput,
    options?: CMIPaymentLinkCallbackOptions,
  ): Promise<CMIPaymentLinkCallbackResult> {
    return this.createCallbackHandler(options).handle(fields);
  }

  /**
   * Captures a pre-authorized order (PostAuth).
   * Leave `amount` out to capture the whole authorized amount; a smaller amount captures part of it.
   */
  async postAuth(request: CMIPostAuthRequest): Promise<CMITransactionResult> {
    const orderId = orderIdOf(request?.orderId);
    const elements: Array<[string, CC5Node]> = [['Type', 'PostAuth'], ['OrderId', orderId]];
    if (request.amount !== undefined) elements.push(['Total', positiveAmount(request.amount, 'capture')]);
    return this.#transaction('postAuth', orderId, elements);
  }

  /**
   * Refunds a captured order (Credit). Leave `amount` out to refund the whole order.
   * Several partial refunds are allowed, up to the captured amount. `currency` goes
   * with `amount` only.
   */
  async refund(request: CMIRefundRequest): Promise<CMITransactionResult> {
    const orderId = orderIdOf(request?.orderId);
    const elements: Array<[string, CC5Node]> = [['Type', 'Credit'], ['OrderId', orderId]];
    if (request.amount !== undefined) {
      const currency = currencyFor(request.currency, this.#accountType, 'refund');
      elements.push(['Total', positiveAmount(request.amount, 'refund')], ['Currency', currency]);
    } else if (request.currency !== undefined) {
      throw new Error(
        'currency is only used with amount (a partial refund). Leave both out for a full refund, ' +
          'or give the amount to refund.',
      );
    }
    return this.#transaction('refund', orderId, elements);
  }

  /** Cancels (voids) an order's pre-authorization, capture, sale or refund. */
  async void(request: CMIVoidRequest): Promise<CMITransactionResult> {
    const orderId = orderIdOf(request?.orderId);
    return this.#transaction('void', orderId, [['Type', 'Void'], ['OrderId', orderId]]);
  }

  /**
   * Queries an order's status. Nothing changes on CMI's side.
   * CMI reports the order's last successful transaction, or its last failed one when none succeeded.
   * For a `transient` status (pending, reversal_required, processing), query again later
   * (CMI suggests every 5 minutes).
   */
  async orderStatus(orderId: string): Promise<CMIOrderStatusResult> {
    const id = orderIdOf(orderId);
    const answer = await this.#transport.send('orderStatus', id, [
      ['OrderId', id],
      ['Extra', [['ORDERSTATUS', 'QUERY']]],
    ]);
    const base = this.#base(answer);
    const found = base.response === 'Approved' && base.procReturnCode === '00';
    if (!found) return { ...base, found };

    // Separate Extra elements win; the ORDERSTATUS name:value text fills any gap.
    const fromText = answer.extra.ORDERSTATUS ? parseOrderStatusText(answer.extra.ORDERSTATUS) : {};
    const merged: Record<string, string> = Object.assign(Object.create(null), fromText);
    for (const [key, value] of Object.entries(answer.extra)) {
      if (value !== '' || merged[key] === undefined) merged[key] = value;
    }
    return {
      ...base,
      found,
      transaction: transactionFromStatusFields(merged),
      maskedPan: optional(answer.extra.PAN),
    };
  }

  /** Lists every transaction of an order (authorizations, captures, refunds, voids). */
  async orderHistory(orderId: string): Promise<CMIOrderHistoryResult> {
    const id = orderIdOf(orderId);
    const answer = await this.#transport.send('orderHistory', id, [
      ['OrderId', id],
      ['Extra', [['ORDERHISTORY', 'QUERY']]],
    ]);
    const base = this.#base(answer);
    const found = base.response === 'Approved' && base.procReturnCode === '00';
    return { ...base, found, transactions: found ? historyLines(answer.extra).map(parseHistoryLine) : [] };
  }

  /**
   * Creates a payment link: a CMI page where the customer pays a fixed amount by card
   * (with 3-D Secure). Send the returned `url` to the customer (e-mail, SMS, invoice...).
   *
   * - `type: 'single'`: paid once, for one order. `orderId`, `customer.name` and
   *   `customer.email` are required. Track it with `orderStatus(orderId)`.
   * - `type: 'multiple'`: paid many times, by many customers, until it expires. It has no
   *   order ID: an `orderId` given here is ignored and not sent to CMI.
   *
   * The amount can never be changed by the customer. `callbackUrl` is optional: without it,
   * CMI calls the callback address configured on your store. With it, verifying what CMI
   * posts there (hash, amount, order) is your responsibility. `okUrl` and `failUrl`, the
   * pages the customer's browser returns to, are optional too.
   * A link is a pre-authorization: capture each payment (`postAuth`) unless your store
   * captures automatically.
   *
   * Refused by CMI: a result with `created: false` and CMI's message.
   * A {@link CMIApiError} means no usable answer came back, or the link CMI returned did
   * not pass the SDK's checks (https, on CMI's API host): CMI may have created the link anyway.
   */
  async createPaymentLink(request: CMIPaymentLinkRequest): Promise<CMIPaymentLinkResult> {
    const { type, orderId, elements } = buildPaymentLinkRequest(request, this.#accountType);
    const answer = await this.#transport.send('createPaymentLink', orderId ?? '(multiple-use link)', elements);
    const base = this.#base(answer);
    const accepted = base.response === 'Approved' && base.procReturnCode === '00';
    if (!accepted) return { ...base, created: false, type };

    const link = checkPaymentLink(answer, this.#transport.describe().apiUrl, type);
    if (!link.ok) {
      throw new CMIApiError('INVALID_RESPONSE', 'createPaymentLink',
        `CMI API createPaymentLink: ${link.reason}. The link is not returned; CMI may have created it anyway.`);
    }
    return {
      ...base,
      created: true,
      type,
      url: link.url,
      token: link.token,
      expiresAt: optional(answer.extra.PAYMENTLINKEXPIRATIONDATE),
    };
  }

  /** Masks the credentials when the client is logged. */
  [Symbol.for('nodejs.util.inspect.custom')](): string {
    const { apiUrl, clientId, password } = this.#transport.describe();
    const storeKey = this.#storeKey ? `, storeKey: '${this.#storeKey.toString()}'` : '';
    return `CMIApiClient { apiUrl: '${apiUrl}', clientId: '${clientId}', password: '${password}'${storeKey} }`;
  }

  toJSON(): Record<string, string> {
    const settings: Record<string, string> = this.#transport.describe();
    if (this.#accountType) settings.accountType = this.#accountType;
    // The confirmation mode only matters for link callbacks, which need the store key.
    if (this.#storeKey) {
      settings.storeKey = this.#storeKey.toString();
      settings.confirmationMode = this.#confirmationMode;
    }
    return settings;
  }

  async #transaction(operation: string, orderId: string, elements: Array<[string, CC5Node]>): Promise<CMITransactionResult> {
    const answer = await this.#transport.send(operation, orderId, elements);
    const base = this.#base(answer);
    const { fields, extra } = answer;
    return {
      ...base,
      approved: base.response === 'Approved' && base.procReturnCode === '00',
      transId: optional(fields.TransId),
      groupId: optional(fields.GroupId),
      authCode: optional(fields.AuthCode),
      hostRefNum: optional(fields.HostRefNum),
      settleId: optional(extra.SETTLEID),
      transactionDate: optional(extra.TRXDATE),
      cardBrand: optional(extra.CARDBRAND),
      cardIssuer: optional(extra.CARDISSUER),
    };
  }

  #base({ fields, extra }: CC5Response): CMIApiResponse {
    return {
      response: fields.Response ?? '',
      procReturnCode: fields.ProcReturnCode ?? '',
      message: optional(fields.ErrMsg),
      errorCode: optional(extra.ERRORCODE ?? fields.ERRORCODE),
      orderId: optional(fields.OrderId),
      fields,
      extra,
    };
  }
}
