// =============================================================================
// API KIT — CMI's back-office XML API (CC5)
//
// Capture (PostAuth), refund (Credit), void, order status, order history and
// payment links,
// called from the shop's server with a CMI API user (not the storeKey).
// Public entry point: `cmi-node/api` (also re-exported by `cmi-node`).
// =============================================================================

export { CMIApiClient } from './CMIApiClient';
export { PaymentLinkCallbackHandler } from './payment-link-callback';
// The framework adapters are shared with the Standard kit: pass the CMIApiClient to them
// to handle payment link callbacks (also available as cmi-node/express, /fastify, /hono, /nextjs, /nestjs).
export {
  createExpressMiddleware,
  createCallbackHandler,
  createNextJsHandler,
  createNextJsAppRouterHandler,
  handleNextJsCallback,
  createFastifyHandler,
  registerFastifyCallback,
  createHonoHandler,
  registerHonoCallback,
  NestJSCallbackHandler,
  createNestJSHandler,
} from '@shared/adapters';
export type { CallbackAnswer } from '@shared/callback/handler';
// The error class and the transport live in src/shared/cc5 (the Tokenization kit will use them too).
export { CMIApiError } from '@shared/cc5';
export type { CMIApiErrorCode } from '@shared/cc5';
export type {
  CMIApiConfig,
  CMIApiResponse,
  CMITransactionResult,
  CMIOrderStatus,
  CMIOrderTransaction,
  CMIOrderStatusResult,
  CMIOrderHistoryEntry,
  CMIOrderHistoryResult,
  CMIPostAuthRequest,
  CMIRefundRequest,
  CMIVoidRequest,
  CMIPaymentLinkType,
  CMIPaymentLinkLanguage,
  CMIPaymentLinkAddress,
  CMIPaymentLinkCustomer,
  CMIPaymentLinkItem,
  CMIPaymentLinkEditable,
  CMISinglePaymentLinkRequest,
  CMIMultiplePaymentLinkRequest,
  CMIPaymentLinkRequest,
  CMIPaymentLinkResult,
  CMIConfirmationMode,
  CMILinkPayment,
  CMIPaymentLinkCallbackOptions,
  CMIPaymentLinkCallbackResult,
  CallbackPaymentLink,
} from './api.types';
export type { AnyCallbackSource, CallbackHandlerOf, CallbackMiddlewareFunction, CallbackOptionsOf, CallbackProcessor, CallbackResultOf, CallbackSource } from '@shared/callback/handler';
// Named in this entry's declaration files: public so that code using them can name them too.
export { CallbackHandlerCore } from '@shared/callback/handler';
export type { CallbackAnswerOptions, CallbackOutcome } from '@shared/callback/handler';
export type { AccountTypeValue } from '@shared/constants/accountType';
export type { Language } from '@shared/constants/languages';
