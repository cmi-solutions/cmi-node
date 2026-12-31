/**
 * API kit: payment link callbacks through the framework adapters the Standard kit uses
 * (cmi-node/express, /fastify, /hono, /nextjs, /nestjs). The same adapter takes a
 * CMIApiClient instead of a CMIPaymentGateway. Callbacks are posted as
 * application/x-www-form-urlencoded, as CMI sends them, signed with a fake store key and
 * with the field names CMI sends for links (paymentLinkToken, linkType).
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import Fastify from 'fastify';
import formbody from '@fastify/formbody';
import { Hono } from 'hono';
import { CMIApiClient } from '../../src/kits/api/CMIApiClient.js';
import type { CMIApiConfig, CMIPaymentLinkCallbackResult } from '../../src/kits/api/api.types.js';
import * as apiKit from '../../src/kits/api/index.js';
import * as standardKit from '../../src/kits/standard/index.js';
import { HashUtil } from '../../src/shared/hash/hash.util.js';
import { configureLogger } from '../../src/shared/logger/index.js';
import { createExpressMiddleware, createCallbackHandler } from '../../src/shared/adapters/express.middleware.js';
import { createFastifyHandler } from '../../src/shared/adapters/fastify.helper.js';
import { createHonoHandler } from '../../src/shared/adapters/hono.helper.js';
import { createNextJsAppRouterHandler, createNextJsHandler } from '../../src/shared/adapters/nextjs.helper.js';
import { createNestJSHandler, NestJSCallbackHandler } from '../../src/shared/adapters/nestjs.helper.js';
import { PaymentLinkCallbackHandler } from '../../src/kits/api/payment-link-callback.js';

configureLogger({ enabled: false });

const STORE_KEY = 'Test-Store-Key-1234'; // fake
const TOKEN = 'TEST-LINK-TOKEN-0001'; // fake

function client(extra: Partial<CMIApiConfig> = {}) {
  return new CMIApiClient({
    apiUrl: 'https://testpayment.cmi.co.ma/fim/api',
    clientId: '600009201',
    username: 'api_user',
    password: 'S3cret-API-Passw0rd!',
    storeKey: STORE_KEY,
    ...extra,
  } as CMIApiConfig);
}

const auto = client({ confirmationMode: 'auto' });
const manual = client({ confirmationMode: 'manual' });

/** A single-use link payment callback as CMI posts it (fields seen on CMI's test server). */
function callback(fields: Record<string, string> = {}): Record<string, string> {
  const body: Record<string, string> = {
    clientid: '600009201',
    oid: 'LINK-0001',
    ReturnOid: 'LINK-0001',
    amount: '120.00',
    currency: '504',
    ProcReturnCode: '00',
    Response: 'Approved',
    AuthCode: '123456',
    TransId: 'TEST-TRANS-0001',
    islemtipi: 'PreAuth',
    paymentlink: 'true',
    paymentLinkToken: TOKEN,
    linkType: 'SPL',
    hashAlgorithm: 'ver3',
    encoding: 'UTF-8',
    ...fields,
  };
  body.HASH = HashUtil.generateForCallback(body, STORE_KEY);
  return body;
}

const form = (fields: Record<string, string>) => ({
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(fields).toString(),
});

/** Accepts the payment of the link this test created: 120.00 MAD on TOKEN. */
const validateOrder = (payment: { amount: number; currency?: string; paymentLink?: { token: string } }) =>
  payment.paymentLink?.token === TOKEN && payment.amount === 120 && payment.currency === '504';

const unsigned = () => {
  const { HASH: _hash, ...rest } = callback();
  return rest;
};

/** The answers every adapter must give, in each confirmation mode. */
const cases: Array<[string, CMIApiClient, () => Record<string, string>, string]> = [
  ["'auto': approved payment", auto, () => callback(), 'ACTION=POSTAUTH'],
  ["'auto': multiple-use link (linkType=MPL)", auto, () => callback({ oid: 'ORDER-0001', linkType: 'MPL' }), 'ACTION=POSTAUTH'],
  ["'auto': declined by the bank", auto, () => callback({ ProcReturnCode: '05', Response: 'Declined' }), 'FAILURE'],
  ["'auto': order refused by validateOrder", auto, () => callback({ amount: '1.00' }), 'FAILURE'],
  ["'auto': tampered amount", auto, () => ({ ...callback(), amount: '1.00' }), 'FAILURE'],
  ["'auto': unsigned callback", auto, unsigned, 'FAILURE'],
  ["'manual': approved payment", manual, () => callback(), 'APPROVED'],
  ["'manual': multiple-use link (linkType=MPL)", manual, () => callback({ oid: 'ORDER-0001', linkType: 'MPL' }), 'APPROVED'],
  ["'manual': declined by the bank", manual, () => callback({ ProcReturnCode: '05', Response: 'Declined' }), 'FAILURE'],
  ["'manual': order refused by validateOrder", manual, () => callback({ amount: '1.00' }), 'FAILURE'],
  ["'manual': tampered amount", manual, () => ({ ...callback(), amount: '1.00' }), 'FAILURE'],
];

describe('the adapters are the same code for both kits', () => {
  it('cmi-node/api and cmi-node/standard export the very same adapter functions', () => {
    for (const name of [
      'createExpressMiddleware',
      'createCallbackHandler',
      'createNextJsHandler',
      'createNextJsAppRouterHandler',
      'handleNextJsCallback',
      'createFastifyHandler',
      'registerFastifyCallback',
      'createHonoHandler',
      'registerHonoCallback',
      'NestJSCallbackHandler',
      'createNestJSHandler',
    ] as const) {
      assert.equal(typeof apiKit[name], 'function', name);
      assert.equal(apiKit[name], standardKit[name], name);
    }
  });

  it('createCallbackHandler(api) builds the payment link handler', () => {
    assert.ok(createCallbackHandler(manual) instanceof PaymentLinkCallbackHandler);
    assert.ok(manual.createCallbackHandler() instanceof PaymentLinkCallbackHandler);
  });
});

describe('a wrong setup fails when the route is created', () => {
  it("'auto' without validateOrder throws (CMI would capture unchecked payments)", () => {
    assert.throws(() => createExpressMiddleware(auto), /validateOrder/);
    assert.throws(() => createFastifyHandler(auto, {}), /validateOrder/);
    assert.throws(() => createHonoHandler(auto), /validateOrder/);
    assert.throws(() => createNextJsAppRouterHandler(auto), /validateOrder/);
    assert.throws(() => new NestJSCallbackHandler(auto), /validateOrder/);
  });

  it('a client without storeKey throws', () => {
    const noKey = client({ storeKey: undefined, confirmationMode: 'manual' });
    assert.throws(() => createExpressMiddleware(noKey), /storeKey is required/);
  });

  it('onSuccess and onFailure must be functions', () => {
    assert.throws(() => createExpressMiddleware(manual, { onSuccess: 'yes' as never }), /onSuccess must be a function/);
    assert.throws(() => createExpressMiddleware(manual, { onFailure: 1 as never }), /onFailure must be a function/);
  });
});

describe("'manual' needs no validateOrder: the callback is still handled and answered APPROVED", () => {
  it('Express: approved → APPROVED, tampered → FAILURE', async () => {
    const app = express();
    app.use(express.urlencoded({ extended: false }));
    app.post('/cb', createExpressMiddleware(manual));
    const server: Server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/cb`;
      assert.equal(await (await fetch(url, form(callback()))).text(), 'APPROVED');
      assert.equal(await (await fetch(url, form({ ...callback(), amount: '1.00' }))).text(), 'FAILURE');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('Express 5 (real server)', () => {
  const servers: Server[] = [];
  const urls = new Map<CMIApiClient, string>();
  before(async () => {
    for (const api of [auto, manual]) {
      const app = express();
      app.use(express.urlencoded({ extended: false }));
      app.post('/cb', createExpressMiddleware(api, { validateOrder }));
      const server: Server = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
      });
      servers.push(server);
      urls.set(api, `http://127.0.0.1:${(server.address() as AddressInfo).port}/cb`);
    }
  });
  after(() => Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve())))));

  for (const [name, api, body, expected] of cases) {
    it(`${name} -> ${expected}`, async () => {
      const res = await fetch(urls.get(api)!, form(body()));
      assert.equal(res.status, 200);
      assert.equal(await res.text(), expected);
    });
  }

  it("prepended fields of another order are ignored: the signed link's payment is checked", async () => {
    const signed = new URLSearchParams(callback()).toString();
    const res = await fetch(urls.get(auto)!, {
      ...form({}),
      body: `oid=ATTACKER-ORDER&amount=1.00&paymentLinkToken=OTHER&${signed}`,
    });
    assert.equal(await res.text(), 'ACTION=POSTAUTH');
  });
});

describe('Fastify 5 with @fastify/formbody (real server)', () => {
  const apps = new Map<CMIApiClient, { url: string; close: () => Promise<void> }>();
  before(async () => {
    for (const api of [auto, manual]) {
      const app = Fastify();
      await app.register(formbody);
      app.post('/cb', createFastifyHandler(api, { validateOrder }));
      const base = await app.listen({ port: 0, host: '127.0.0.1' });
      apps.set(api, { url: `${base}/cb`, close: () => app.close() });
    }
  });
  after(() => Promise.all([...apps.values()].map((a) => a.close())));

  for (const [name, api, body, expected] of cases) {
    it(`${name} -> ${expected}`, async () => {
      const res = await fetch(apps.get(api)!.url, form(body()));
      assert.equal(res.status, 200);
      assert.equal(await res.text(), expected);
    });
  }
});

describe('Hono 4 (app.request, real Request objects)', () => {
  const apps = new Map<CMIApiClient, Hono>();
  for (const api of [auto, manual]) {
    const app = new Hono();
    app.post('/cb', createHonoHandler(api, { validateOrder }));
    apps.set(api, app);
  }

  for (const [name, api, body, expected] of cases) {
    it(`${name} -> ${expected}`, async () => {
      const res = await apps.get(api)!.request('/cb', form(body()));
      assert.equal(res.status, 200);
      assert.equal(await res.text(), expected);
    });
  }
});

describe('Next.js App Router (route.ts, real Request objects)', () => {
  const handlers = new Map([auto, manual].map((api) => [api, createNextJsAppRouterHandler(api, { validateOrder })]));

  for (const [name, api, body, expected] of cases) {
    it(`${name} -> ${expected}`, async () => {
      const res = await handlers.get(api)!(new Request('https://shop.example.ma/api/cmi/link-callback', form(body())));
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'text/plain');
      assert.equal(await res.text(), expected);
    });
  }
});

/** A minimal Express-like response, as Next.js Pages Router and NestJS (@Res()) give. */
function fakeResponse() {
  const sent: { status?: number; body?: string } = {};
  const res = {
    status(code: number) {
      sent.status = code;
      return res;
    },
    send(body: string) {
      sent.body = body;
      return res;
    },
  };
  return { res, sent };
}

describe('Next.js Pages Router (parsed body)', () => {
  const handlers = new Map([auto, manual].map((api) => [api, createNextJsHandler(api, { validateOrder })]));

  for (const [name, api, body, expected] of cases) {
    it(`${name} -> ${expected}`, async () => {
      const { res, sent } = fakeResponse();
      await handlers.get(api)!({ method: 'POST', body: body() }, res);
      assert.deepEqual(sent, { status: 200, body: expected });
    });
  }
});

describe('NestJS (@Body() and @Res())', () => {
  const handlers = new Map([auto, manual].map((api) => [api, createNestJSHandler(api, { validateOrder })]));

  for (const [name, api, body, expected] of cases) {
    it(`${name} -> ${expected}`, async () => {
      const { res, sent } = fakeResponse();
      await handlers.get(api)!(body(), res);
      assert.deepEqual(sent, { status: 200, body: expected });
    });
  }

  it('process() gives the payment link result, typed for the API kit', async () => {
    const nest = new NestJSCallbackHandler(manual, { validateOrder });
    const result: CMIPaymentLinkCallbackResult = await nest.process(callback());
    assert.equal(result.response, 'APPROVED');
    assert.equal(result.paid, true);
    assert.deepEqual(result.payment?.paymentLink, { token: TOKEN, type: 'single' });
    assert.equal(nest.getResponseString(result), 'APPROVED');
  });
});

describe('onSuccess / onFailure', () => {
  it('onSuccess gets the payment after CMI was answered; a throw in it does not change the answer', async () => {
    const order: string[] = [];
    let paid: CMIPaymentLinkCallbackResult | undefined;
    const middleware = createExpressMiddleware(auto, {
      validateOrder,
      onSuccess: (result) => {
        order.push('onSuccess');
        paid = result;
        throw new Error('database down');
      },
    });
    const res = {
      status() {
        return res;
      },
      send(body: string) {
        order.push(`answer:${body}`);
        return res;
      },
    };
    await middleware({ method: 'POST', body: callback() }, res);
    assert.deepEqual(order, ['answer:ACTION=POSTAUTH', 'onSuccess']);
    assert.equal(paid?.status, 'paid');
    assert.equal(paid?.payment?.orderId, 'LINK-0001');
    assert.equal(paid?.payment?.paymentLink?.token, TOKEN);
  });

  it('onFailure runs for declined, refused and invalid callbacks; onSuccess never does', async () => {
    const seen: string[] = [];
    const handler = manual.createCallbackHandler({
      validateOrder,
      onSuccess: () => {
        seen.push('success');
      },
      onFailure: (result) => {
        seen.push(result.status);
      },
    });
    await handler.handle(callback({ ProcReturnCode: '05' }));
    await handler.handle(callback({ amount: '1.00' }));
    await handler.handle(unsigned());
    assert.deepEqual(seen, ['declined', 'rejected', 'invalid']);
  });

  it('handlePaymentLinkCallback runs onSuccess too, before it resolves', async () => {
    let ran = false;
    const result = await manual.handlePaymentLinkCallback(callback(), {
      validateOrder,
      onSuccess: () => {
        ran = true;
      },
    });
    assert.equal(result.response, 'APPROVED');
    assert.equal(ran, true);
  });
});
