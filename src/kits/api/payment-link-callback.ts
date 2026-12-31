// src/kits/api/payment-link-callback.ts
//
// CMI's callback after a payment link is paid, for merchants who use only the API kit.
// CMI posts the result to the store's callback address (or the link's callbackUrl),
// signed with the storeKey, exactly as for the hosted payment page. The answer decides
// what CMI does with the pre-authorization:
// - "ACTION=POSTAUTH" (confirmationMode 'auto'): CMI captures it at once;
// - "APPROVED" (confirmationMode 'manual'): nothing is captured, it stays pre-authorized;
// - "FAILURE": a payment the bank refused, an invalid hash, or an order the merchant refused.
//   (The Standard kit acknowledges a refused payment with "APPROVED", as CMI's reference
//   callback.php does; for payment links the answer to a refusal is "FAILURE".)
// The hash is checked by the same code as the Standard kit's (src/shared/hash), and the
// answer, onSuccess / onFailure and the framework adapters (cmi-node/express, /fastify,
// /hono, /nextjs, /nestjs) come from the handler core both kits share
// (src/shared/callback/handler.ts): only the verification below is specific to links.

import { HashUtil } from '@shared/hash/hash.util';
import { timingSafeCompare } from '@shared/security';
import type { SecretString } from '@shared/security/secret-string.util';
import { SUPPORTED_CONFIRMATION_MODES, isSupportedConfirmationMode } from '@shared/constants/confirmationModes';
import { callbackFieldsOf, fieldOf, paymentLinkOf, type CallbackInput } from '@shared/callback/fields';
import { logger } from '@shared/logger';
import { CallbackHandlerCore, type CallbackOutcome } from '@shared/callback/handler';
import type {
  CMIConfirmationMode,
  CMILinkPayment,
  CMIPaymentLinkCallbackOptions,
  CMIPaymentLinkCallbackResult,
} from './api.types';

/** Checks the `confirmationMode` setting like the Standard kit: 'auto' or 'manual', any case; default 'manual'. */
export function confirmationModeOf(value: unknown): CMIConfirmationMode {
  if (value === undefined || value === null || value === '') return 'manual';
  if (typeof value !== 'string' || !isSupportedConfirmationMode(value)) {
    throw new Error(
      `Unsupported confirmation mode: "${String(value)}". Supported modes: ${SUPPORTED_CONFIRMATION_MODES.join(', ')}`,
    );
  }
  return value.toLowerCase() as CMIConfirmationMode;
}

function amountOf(value: string | undefined): number {
  const parsed = Number.parseFloat(value ?? '');
  return Number.isFinite(parsed) ? parsed : 0;
}

function paymentOf(fields: Record<string, string>, returnCode: string): CMILinkPayment {
  const payment: CMILinkPayment = {
    orderId: fieldOf(fields, 'oid', 'ReturnOid', 'OrderId'),
    amount: amountOf(fieldOf(fields, 'amount', 'Total')),
    currency: fieldOf(fields, 'currency', 'Currency'),
    transactionId: fieldOf(fields, 'TransId', 'transId'),
    returnCode,
    response: fieldOf(fields, 'Response', 'response'),
    authCode: fieldOf(fields, 'AuthCode', 'authCode', 'AUTHCODE'),
    hostRefNum: fieldOf(fields, 'HostRefNum', 'hostRefNum', 'HOSTREFNUM'),
    transactionDate: fieldOf(fields, 'EXTRA.TRXDATE', 'EXTRA.trxdate', 'extra.trxdate'),
    maskedPan: fieldOf(fields, 'MaskedPan', 'maskedPan', 'MASKEDPAN'),
    errorMessage: fieldOf(fields, 'ErrMsg', 'errMsg', 'ERRMSG'),
    errorCode: fieldOf(fields, 'ErrCode', 'errcode', 'ERRCODE', 'EXTRA.ERRORCODE'),
  };
  const link = paymentLinkOf(fields);
  if (link) payment.paymentLink = link;
  for (const key of Object.keys(payment) as Array<keyof CMILinkPayment>) {
    if (payment[key] === undefined) delete payment[key];
  }
  return payment;
}

let warnedNoValidateOrder = false;

/**
 * Handles CMI's callback after a payment link is paid. Build it with
 * `api.createCallbackHandler(options)`, or let a framework adapter build it:
 * `createExpressMiddleware(api, options)`, `createNextJsAppRouterHandler(api, options)`...
 *
 * The answer to CMI follows the client's confirmationMode:
 * - 'auto': an approved, accepted payment is answered "ACTION=POSTAUTH" (CMI captures it);
 * - 'manual': it is answered "APPROVED" (it stays pre-authorized: capture it later with postAuth());
 * - a payment the bank refused, an invalid hash or a refused order gets "FAILURE".
 */
export class PaymentLinkCallbackHandler extends CallbackHandlerCore<CMIPaymentLinkCallbackResult> {
  readonly #storeKey: SecretString;
  readonly #mode: CMIConfirmationMode;
  readonly #validateOrder: CMIPaymentLinkCallbackOptions['validateOrder'];

  /**
   * Checks the setup at once, so a wrong one fails when the route is created, not at the first payment:
   * the storeKey is required, and 'auto' needs validateOrder.
   */
  constructor(
    storeKey: SecretString | undefined,
    mode: CMIConfirmationMode,
    options?: CMIPaymentLinkCallbackOptions,
  ) {
    if (!storeKey) {
      throw new Error(
        'storeKey is required to handle payment link callbacks: pass it to CMIApiClient (it is the key CMI signs callbacks with).',
      );
    }
    const validateOrder = options?.validateOrder;
    if (validateOrder !== undefined && typeof validateOrder !== 'function') {
      throw new TypeError('validateOrder must be a function.');
    }
    for (const name of ['onSuccess', 'onFailure'] as const) {
      if (options?.[name] !== undefined && typeof options[name] !== 'function') {
        throw new TypeError(`${name} must be a function.`);
      }
    }
    if (mode === 'auto' && !validateOrder) {
      throw new Error(
        "confirmationMode is 'auto' but no validateOrder was given: CMI would capture payments whose order and amount " +
          'were never checked. Pass validateOrder with the callback options.',
      );
    }
    // A payment the bank refused is answered FAILURE (the shared core's default is APPROVED).
    super({ onSuccess: options?.onSuccess, onFailure: options?.onFailure, declinedResponse: 'FAILURE' });
    this.#storeKey = storeKey;
    this.#mode = mode;
    this.#validateOrder = validateOrder;
  }

  protected outcomeOf(result: CMIPaymentLinkCallbackResult): CallbackOutcome {
    if (result.status === 'paid') return 'success';
    if (result.status === 'declined') return 'declined';
    return 'failure';
  }

  protected successAnswerOf(result: CMIPaymentLinkCallbackResult): string {
    return result.response;
  }

  /** Verifies the callback and checks the order. Errors in the input never throw: they give a FAILURE result. */
  protected async evaluateResult(input: unknown): Promise<CMIPaymentLinkCallbackResult> {
    const storeKey = this.#storeKey;
    const mode = this.#mode;
    const validateOrder = this.#validateOrder;
    let fields: Record<string, string>;
    try {
      fields = callbackFieldsOf(input as CallbackInput);
    } catch {
      return { response: 'FAILURE', status: 'invalid', verified: false, paid: false, message: 'Unreadable callback' };
    }

    const receivedHash = fields.HASH || fields.hash;
    if (!receivedHash) {
      return {
        response: 'FAILURE',
        status: 'invalid',
        verified: false,
        paid: false,
        message: 'Hash not found in callback',
      };
    }
    if (!timingSafeCompare(receivedHash, HashUtil.generateForCallback(fields, storeKey))) {
      logger.warn('Payment link callback: hash verification failed (wrong storeKey, or the callback was altered).');
      return {
        response: 'FAILURE',
        status: 'invalid',
        verified: false,
        paid: false,
        message: 'Hash verification failed - possible tampering',
      };
    }

    const returnCode = fieldOf(fields, 'ProcReturnCode', 'ReturnCode') ?? '';
    const payment = paymentOf(fields, returnCode);

    if (returnCode !== '00') {
      // An authentic callback for a payment the bank refused: answered FAILURE.
      return {
        response: 'FAILURE',
        status: 'declined',
        verified: true,
        paid: false,
        message: `Payment declined with return code: ${returnCode || '(none)'}`,
        payment,
      };
    }

    if (validateOrder) {
      let accepted = false;
      let reason = 'validateOrder returned false';
      try {
        accepted = (await Promise.resolve(validateOrder(payment))) === true;
      } catch (error) {
        reason = `validateOrder threw: ${error instanceof Error ? error.message : String(error)}`;
        logger.error('Payment link callback: order validation error:', error);
      }
      if (!accepted) {
        return {
          response: 'FAILURE',
          status: 'rejected',
          verified: true,
          paid: false,
          message: `Order validation failed (${reason})`,
          payment,
        };
      }
    } else if (!warnedNoValidateOrder) {
      warnedNoValidateOrder = true;
      logger.warn(
        "handlePaymentLinkCallback: confirmationMode is 'manual' but no validateOrder was given. Payments are approved " +
          'without checking that the order exists, matches the amount and was not already paid.',
      );
    }

    return {
      response: mode === 'auto' ? 'ACTION=POSTAUTH' : 'APPROVED',
      status: 'paid',
      verified: true,
      paid: true,
      message: mode === 'auto' ? 'Payment approved: CMI captures it' : 'Payment approved: it stays pre-authorized',
      payment,
    };
  }
}
