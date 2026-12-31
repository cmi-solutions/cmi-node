// src/kits/standard/callback/CallbackHandler.ts
import type { CMIPaymentGateway } from "@standard/CMIPaymentGateway";
import { CallbackHandlerOptions, CallbackResult } from "@standard/types";
import { logger } from "@shared/logger";
import { CallbackHandlerCore, type CallbackOutcome } from "@shared/callback/handler";

export type { CallbackAnswer } from "@shared/callback/handler";

/**
 * Framework‑agnostic callback handling for the hosted payment page.
 *
 * The answer to CMI, onSuccess / onFailure and the middleware come from the code
 * both kits share (src/shared/callback/handler.ts); this class only verifies the
 * callback with the gateway and checks the order with `validateOrder`.
 *
 * **Security Note:** This handler verifies the SHA-512 hash to ensure data integrity,
 * but it does NOT provide built-in replay attack protection or rate limiting.
 * Consumers MUST implement their own idempotency logic (e.g., checking if the
 * `orderId` has already been processed in their database) to prevent multiple
 * executions for the same payment.
 */
export class CallbackHandler extends CallbackHandlerCore<CallbackResult> {
  private gateway: CMIPaymentGateway;
  private validateOrder: CallbackHandlerOptions['validateOrder'];
  private warnedNoValidateOrder = false;

  constructor(gateway: CMIPaymentGateway, options?: CallbackHandlerOptions) {
    super(options);
    this.gateway = gateway;
    this.validateOrder = options?.validateOrder;
  }

  protected evaluateResult(params: unknown): Promise<CallbackResult> {
    return this.verifyAndValidate(params);
  }

  protected outcomeOf(result: CallbackResult): CallbackOutcome {
    if (result.success) return 'success';
    if (result.status === 'DECLINED' && result.verified) return 'declined';
    return 'failure';
  }

  protected successAnswerOf(result: CallbackResult): string {
    return result.status;
  }

  /**
   * Verify the callback, then let the merchant check the order (`validateOrder`)
   * before anything is answered to CMI — as CMI's integration guide requires
   * (the order exists and its amount matches). A rejected or failing check turns
   * the result into a FAILURE, so CMI does not capture the payment.
   */
  private async verifyAndValidate(params: unknown): Promise<CallbackResult> {
    const result: CallbackResult = this.gateway.verifyCallback(params as Record<string, unknown>);
    if (!result.success) {
      return result;
    }

    if (!this.validateOrder) {
      if (!this.warnedNoValidateOrder) {
        this.warnedNoValidateOrder = true;
        // Both modes need the check: in 'auto' CMI captures at once; in 'manual' the
        // payment is approved and onSuccess runs for every replay of the same callback.
        const effect = this.gateway.getConfirmationMode() === 'auto'
          ? 'Payments are captured'
          : 'Payments are approved (and onSuccess runs for every replayed callback)';
        logger.warn(
          `CallbackHandler: confirmationMode is '${this.gateway.getConfirmationMode()}' but no validateOrder was given. ` +
          `${effect} without checking that the order exists, matches the amount ` +
          "and was not already paid. Pass validateOrder to check the order before CMI is answered."
        );
      }
      return result;
    }

    let accepted = false;
    let reason = 'validateOrder returned false';
    try {
      accepted = (await Promise.resolve(this.validateOrder(result))) === true;
    } catch (error) {
      reason = `validateOrder threw: ${error instanceof Error ? error.message : String(error)}`;
      logger.error('Order validation error:', error);
    }

    if (accepted) {
      return result;
    }
    return {
      ...result,
      success: false,
      status: 'FAILURE',
      message: `Order validation failed (${reason})`,
    };
  }
}
