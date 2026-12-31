// src/kits/standard/adapters/nestjs.helper.ts

import type { AnyCallbackSource, CallbackOptionsOf, CallbackProcessor, CallbackResultOf } from "@shared/callback/handler";
import { logger } from "@shared/logger";

// Types of the adapters' signatures, public so that declaration files that use them can name them.
export type { AnyCallbackSource, CallbackAnswer, CallbackHandlerOf, CallbackMiddlewareFunction, CallbackOptionsOf, CallbackProcessor, CallbackResultOf, CallbackSource } from "@shared/callback/handler";

/**
 * NestJS callback handler wrapper
 * 
 * Since NestJS uses decorators and dependency injection,
 * we provide a simple wrapper class that can be used in controllers.
 * 
 * @example
 * ```typescript
 * // payment.controller.ts
 * import { Controller, Post, Body, Res } from '@nestjs/common';
 * import { Response } from 'express';
 * import { CMIPaymentGateway, NestJSCallbackHandler } from 'cmi-node';
 * 
 * @Controller('payment')
 * export class PaymentController {
 *   private callbackHandler: NestJSCallbackHandler;
 * 
 *   constructor() {
 *     const gateway = new CMIPaymentGateway({
 *       clientId: process.env.CMI_CLIENT_ID!,
 *       storeKey: process.env.CMI_STORE_KEY!,
 *       gatewayUrl: process.env.CMI_GATEWAY_URL!,
 *       storetype: '3d_pay_hosting',
 *       trantype: 'PreAuth',
 *       callbackUrl: 'https://yoursite.com/payment/callback',
 *       confirmationMode: 'auto'
 *     });
 * 
 *     this.callbackHandler = new NestJSCallbackHandler(gateway, {
 *       onSuccess: async (result) => {
 *         await this.orderService.markAsPaid(result.orderData?.orderId);
 *       },
 *       onFailure: async (result) => {
 *         console.error('Payment failed:', result.message);
 *       }
 *     });
 *   }
 * 
 *   @Post('callback')
 *   async handleCallback(@Body() body: any, @Res() res: Response) {
 *     return this.callbackHandler.handle(body, res);
 *   }
 * }
 * ```
 */
export class NestJSCallbackHandler<S extends AnyCallbackSource = AnyCallbackSource> {
    private handler: CallbackProcessor<CallbackResultOf<S>>;

    constructor(source: S, options?: CallbackOptionsOf<S>) {
        this.handler = source.createCallbackHandler(options);
    }

    /**
     * Handle callback request
     * 
     * @param body - Request body from @Body() decorator
     * @param res - Response object from @Res() decorator
     */
    async handle(body: any, res: any): Promise<any> {
        let sent: unknown;
        try {
            const { result, response } = await this.handler.evaluate(body ?? {});

            // Answer CMI first, then run onSuccess / onFailure.
            sent = res.status(response.status).send(response.body);
            await this.handler.notify(result);
            return sent;
        } catch (error) {
            logger.error('NestJS callback handler error:', error);
            if (sent !== undefined) return sent;
            const answer = this.handler.errorResponse();
            return res.status(answer.status).send(answer.body);
        }
    }

    /**
     * Handle callback and return result (for custom response handling)
     * 
     * @param body - Request body
     * @returns CallbackResult
     * 
     * @example
     * ```typescript
     * @Post('callback')
     * async handleCallback(@Body() body: any): Promise<string> {
     *   const result = await this.callbackHandler.process(body);
     *   
     *   // Custom logic here
     *   if (result.success) {
     *     await this.sendNotification(result.orderData);
     *   }
     *   
     *   return result.success ? result.status : 'FAILURE';
     * }
     * ```
     */
    async process(body: any): Promise<CallbackResultOf<S>> {
        return this.handler.handle(body);
    }

    /**
     * Get the appropriate response string for a result
     */
    getResponseString(result: CallbackResultOf<S>): string {
        const response = this.handler.getResponse(result);
        return response.body;
    }
}

/**
 * Create a simple callback handler function for NestJS
 * 
 * Alternative to using the class-based approach
 * 
 * @example
 * ```typescript
 * import { createNestJSHandler } from 'cmi-node';
 * 
 * const handleCallback = createNestJSHandler(gateway, {
 *   onSuccess: async (result) => {
 *     await updateOrder(result.orderData?.orderId);
 *   }
 * });
 * 
 * @Post('callback')
 * async callback(@Body() body: any, @Res() res: Response) {
 *   return handleCallback(body, res);
 * }
 * ```
 */
export function createNestJSHandler<S extends AnyCallbackSource>(
    source: S,
    options?: CallbackOptionsOf<S>
) {
    const nestHandler = new NestJSCallbackHandler(source, options);

    return async (body: any, res: any) => {
        return nestHandler.handle(body, res);
    };
}
