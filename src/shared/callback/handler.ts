// src/shared/callback/handler.ts
//
// What every CMI callback handler shares, whichever kit verifies the callback:
// the answer sent to CMI, onSuccess / onFailure, the Express-style middleware, and
// the framework adapters in src/shared/adapters. A kit only says how a callback is
// verified and accepted (evaluateResult) and how its result reads (outcomeOf,
// successAnswerOf):
// - the Standard kit: CallbackHandler (hosted payment page callbacks);
// - the API kit: PaymentLinkCallbackHandler (payment link callbacks).

import { logger } from '@shared/logger';

/** Status and body to answer CMI with. */
export interface CallbackAnswer {
  status: number;
  body: string;
}

/**
 * How a callback result reads:
 * - `success`: authentic, approved and accepted → "ACTION=POSTAUTH" or "APPROVED";
 * - `declined`: authentic callback of a refused payment → acknowledged with "APPROVED";
 * - `failure`: invalid hash, technical error or refused order → "FAILURE".
 */
export type CallbackOutcome = 'success' | 'declined' | 'failure';

/** The answer and notification options both kits' handlers accept. */
export interface CallbackAnswerOptions<R> {
  autoRespond?: boolean;
  successResponse?: string;
  failureResponse?: string;
  declinedResponse?: string;
  onSuccess?: (result: R) => void | Promise<void>;
  onFailure?: (result: R) => void | Promise<void>;
  supportGetMethod?: boolean;
}

/** Express / Connect-style middleware. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- framework request and response objects
export type CallbackMiddlewareFunction = (req: any, res: any, next?: (...args: any[]) => any) => Promise<void>;

/** What the framework adapters need from a callback handler. */
export interface CallbackProcessor<R> {
  /** Whether callback parameters may be read from the URL query string of a GET request. */
  readonly supportsGetMethod: boolean;
  evaluate(params: unknown): Promise<{ result: R; response: CallbackAnswer }>;
  notify(result: R): Promise<void>;
  handle(params: unknown): Promise<R>;
  getResponse(result: R): CallbackAnswer;
  errorResponse(): CallbackAnswer;
  middleware(): CallbackMiddlewareFunction;
}

/**
 * Anything the framework adapters can build a callback handler from:
 * a CMIPaymentGateway (Standard kit) or a CMIApiClient (API kit).
 */
export interface CallbackSource<O, R> {
  createCallbackHandler(options?: O): CallbackProcessor<R>;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- any source, whatever its option and result types
export type AnyCallbackSource = CallbackSource<any, any>;

/** The options a source's callback handler takes. */
export type CallbackOptionsOf<S extends AnyCallbackSource> = Parameters<S['createCallbackHandler']>[0];

/** The callback handler a source builds. */
export type CallbackHandlerOf<S extends AnyCallbackSource> = ReturnType<S['createCallbackHandler']>;

/** The result a source's callback handler gives. */
export type CallbackResultOf<S extends AnyCallbackSource> =
  CallbackHandlerOf<S> extends CallbackProcessor<infer R> ? R : never;

/**
 * Framework-agnostic callback handling, shared by both kits.
 *
 * **Security Note:** the kit's handler verifies the SHA-512 hash, but there is no
 * built-in replay protection or rate limiting. Consumers MUST make processing
 * idempotent (e.g. check whether the order was already processed) so that a
 * replayed callback does not run twice.
 */
export abstract class CallbackHandlerCore<R> implements CallbackProcessor<R> {
  private readonly answers: Required<CallbackAnswerOptions<R>>;

  protected constructor(options?: CallbackAnswerOptions<R>) {
    this.answers = {
      autoRespond: options?.autoRespond ?? true,
      successResponse: options?.successResponse ?? '',
      failureResponse: options?.failureResponse ?? 'FAILURE',
      declinedResponse: options?.declinedResponse ?? 'APPROVED',
      onSuccess: options?.onSuccess ?? (() => {}),
      onFailure: options?.onFailure ?? (() => {}),
      supportGetMethod: options?.supportGetMethod ?? false,
    };

    if (this.answers.supportGetMethod) {
      logger.warn(
        "Security Warning: 'supportGetMethod' is enabled. CMI callback parameters (including sensitive payment data) will be accepted via URL query strings. Ensure your server access logs and CDNs do not expose these query strings.",
      );
    }
  }

  /** Verifies the callback and checks the order: the kit-specific part. Never throws for bad input. */
  protected abstract evaluateResult(params: unknown): Promise<R>;

  /** How a result reads: success, declined or failure. */
  protected abstract outcomeOf(result: R): CallbackOutcome;

  /** The default answer for a successful result: "ACTION=POSTAUTH" or "APPROVED". */
  protected abstract successAnswerOf(result: R): string;

  /** Whether callback parameters may be read from the URL query string of a GET request. */
  get supportsGetMethod(): boolean {
    return this.answers.supportGetMethod;
  }

  /** Express/Connect‑style middleware usable in any framework */
  middleware(): CallbackMiddlewareFunction {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- framework request and response objects
    return async (req: any, res: any, next?: (...args: any[]) => any): Promise<void> => {
      try {
        const params = this.extractParams(req);
        const { result, response } = await this.evaluate(params);

        // IMPORTANT: Send the response to CMI FIRST, based on the verification
        // result and `validateOrder` (which runs before any answer, so an order
        // that doesn't match is never captured). If we let onSuccess run first,
        // a throw inside it would cause a 500 FAILURE response even though the
        // payment was legitimately verified.
        if (this.answers.autoRespond) {
          // Send response to CMI inside a try-catch to prevent
          // double-send if res.send() throws (e.g. socket closed,
          // headers already sent).
          try {
            res.status(response.status).send(response.body);
          } catch (sendError) {
            logger.error('Failed to send response to CMI:', sendError);
            // Do NOT attempt a second res.send() — the socket/response
            // is in an unknown state.  Fall through to consumer callbacks
            // so the payment can still be processed on our side.
          }

          // Invoke consumer callbacks AFTER the response is committed.
          // Errors here are logged but do NOT change the response.
          await this.notify(result);
        } else {
          req.paymentResult = result;
          if (next) {
            next();
          } else {
            logger.warn(
              'CallbackHandler: autoRespond is false and no next() was given, so nothing answers CMI. ' +
                'Send the answer yourself (see getResponse()), or leave autoRespond enabled.',
            );
          }

          // Invoke consumer callbacks AFTER next() for non-autoRespond mode.
          await this.notify(result);
        }
      } catch (error) {
        logger.error('Callback handler error:', error);
        if (this.answers.autoRespond) {
          try {
            const answer = this.errorResponse();
            res.status(answer.status).send(answer.body);
          } catch (sendError) {
            // Response is in an unknown state — nothing more we can do.
            logger.error('Failed to send error response:', sendError);
          }
        } else if (next) {
          next(error);
        }
      }
    };
  }

  /**
   * Extract params from the incoming request.
   *
   * @security `supportGetMethod` — enabling this option causes CMI callback
   * parameters (including order ID, amount, and return codes) to arrive via
   * the URL query string. Query strings are recorded in server access logs,
   * browser history, and HTTP `Referer` headers sent to third-party resources.
   * Only enable this option if your infrastructure cannot receive POST requests
   * and you have taken steps to redact sensitive query parameters from logs.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- framework request object
  private extractParams(req: any): unknown {
    const method = (req.method || 'POST').toUpperCase();

    if (method === 'POST') {
      return req.body || {};
    }

    if (this.answers.supportGetMethod) {
      return req.query || req.body || {};
    }

    return req.body || {};
  }

  /**
   * Verify the callback and work out the answer for CMI, without running
   * `onSuccess` / `onFailure`. Adapters send `response` first, then call
   * {@link notify}, so a slow consumer callback cannot delay CMI's answer.
   */
  async evaluate(params: unknown): Promise<{ result: R; response: CallbackAnswer }> {
    const result = await this.evaluateResult(params);
    return { result, response: this.getResponse(result) };
  }

  /**
   * Run `onSuccess` or `onFailure` for a result. Errors thrown by the consumer
   * are logged and never propagate, so they cannot change the answer to CMI.
   */
  async notify(result: R): Promise<void> {
    try {
      if (this.outcomeOf(result) === 'success') {
        await Promise.resolve(this.answers.onSuccess(result));
      } else {
        await Promise.resolve(this.answers.onFailure(result));
      }
    } catch (callbackError) {
      logger.error('User callback error (CMI answer not affected):', callbackError);
    }
  }

  /**
   * Handle callback params directly (for frameworks that manage their own response).
   *
   * `onSuccess` / `onFailure` run before this resolves. Consumer errors are
   * caught and logged, so they do not prevent the result from being returned.
   */
  async handle(params: unknown): Promise<R> {
    const { result } = await this.evaluate(params);
    await this.notify(result);
    return result;
  }

  /**
   * The answer CMI expects for this result (as in CMI's reference callback.php):
   * - approved payment → "ACTION=POSTAUTH" or "APPROVED" (confirmation mode), or `successResponse`
   * - authentic decline → "APPROVED" (acknowledgement), or `declinedResponse`
   * - invalid hash, technical error or rejected order → "FAILURE", or `failureResponse`
   */
  getResponse(result: R): CallbackAnswer {
    switch (this.outcomeOf(result)) {
      case 'success':
        return { status: 200, body: this.answers.successResponse || this.successAnswerOf(result) };
      case 'declined':
        return { status: 200, body: this.answers.declinedResponse };
      default:
        return { status: 200, body: this.answers.failureResponse };
    }
  }

  /** The answer sent when handling the callback threw unexpectedly. */
  errorResponse(): CallbackAnswer {
    return { status: 500, body: this.answers.failureResponse };
  }
}
