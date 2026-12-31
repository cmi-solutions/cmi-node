/**
 * API kit: CMI's callback after a payment link is paid (handlePaymentLinkCallback), and the
 * Standard kit reporting the link of a payment. Callbacks are signed here with the same
 * ver3 hash CMI uses (callback.php), with a fake store key.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { CMIApiClient, CMIPaymentGateway } from '../../src/index.js';
import type { CMIApiConfig, CMILinkPayment } from '../../src/index.js';
import { HashUtil } from '../../src/shared/hash/hash.util.js';
import { configureLogger } from '../../src/shared/logger/index.js';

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

/** A link payment callback as CMI posts it, signed with `key`. */
function callback(fields: Record<string, string> = {}, key = STORE_KEY): Record<string, string> {
  const body: Record<string, string> = {
    clientid: '600009201',
    oid: 'INV-2026-0042',
    amount: '350.00',
    currency: '504',
    ProcReturnCode: '00',
    Response: 'Approved',
    AuthCode: '123456',
    TransId: '26364ABCD12345',
    HostRefNum: '636400000123',
    MaskedPan: '400000***0010',
    'EXTRA.TRXDATE': '20261230 10:00:00',
    'EXTRA.PAYMENTLINKTOKEN': TOKEN,
    'EXTRA.PAYMENTLINKTYPE': 'SINGLE_LINK_PAYMENT',
    hashAlgorithm: 'ver3',
    encoding: 'UTF-8',
    ...fields,
  };
  body.HASH = HashUtil.generateForCallback(body, key);
  return body;
}

const accept = () => true;

describe('handlePaymentLinkCallback: answers', () => {
  it("'auto': an approved, accepted payment is answered ACTION=POSTAUTH", async () => {
    let seen: CMILinkPayment | undefined;
    const result = await client({ confirmationMode: 'auto' }).handlePaymentLinkCallback(callback(), {
      validateOrder: (payment) => {
        seen = payment;
        return true;
      },
    });
    assert.equal(result.response, 'ACTION=POSTAUTH');
    assert.equal(result.status, 'paid');
    assert.equal(result.paid, true);
    assert.equal(result.verified, true);
    assert.deepEqual(seen, result.payment);
    assert.deepEqual(result.payment, {
      orderId: 'INV-2026-0042',
      amount: 350,
      currency: '504',
      transactionId: '26364ABCD12345',
      returnCode: '00',
      response: 'Approved',
      authCode: '123456',
      hostRefNum: '636400000123',
      transactionDate: '20261230 10:00:00',
      maskedPan: '400000***0010',
      paymentLink: { token: TOKEN, type: 'single' },
    });
  });

  it("'manual' (the default): an approved payment is answered APPROVED and stays pre-authorized", async () => {
    for (const api of [client(), client({ confirmationMode: 'manual' }), client({ confirmationMode: 'MANUAL' })]) {
      assert.equal(api.getConfirmationMode(), 'manual');
      const result = await api.handlePaymentLinkCallback(callback(), { validateOrder: accept });
      assert.equal(result.response, 'APPROVED');
      assert.equal(result.paid, true);
    }
    // Without validateOrder too ('manual' only), with a warning.
    const result = await client().handlePaymentLinkCallback(callback());
    assert.equal(result.response, 'APPROVED');
  });

  it('a payment refused by the bank is answered FAILURE and never captured', async () => {
    let called = false;
    const result = await client({ confirmationMode: 'auto' }).handlePaymentLinkCallback(
      callback({ ProcReturnCode: '05', Response: 'Declined', ErrMsg: 'Refusée', AuthCode: '' }),
      {
        validateOrder: () => {
          called = true;
          return true;
        },
      },
    );
    assert.equal(result.response, 'FAILURE');
    assert.equal(result.status, 'declined');
    assert.equal(result.paid, false);
    assert.equal(result.payment?.returnCode, '05');
    assert.equal(called, false, 'validateOrder is not asked about a declined payment');
  });

  it('validateOrder returning false, throwing or rejecting gives FAILURE', async () => {
    const api = client({ confirmationMode: 'auto' });
    for (const validateOrder of [
      () => false,
      () => 'yes' as unknown as boolean,
      () => {
        throw new Error('db down');
      },
      () => Promise.reject(new Error('db down')),
    ]) {
      const result = await api.handlePaymentLinkCallback(callback(), { validateOrder });
      assert.equal(result.response, 'FAILURE');
      assert.equal(result.status, 'rejected');
      assert.equal(result.paid, false);
      assert.equal(result.verified, true);
    }
  });

  it("reads CMI's real callback fields for a multiple-use link (paymentLinkToken, linkType=MPL)", async () => {
    // Field names and values as CMI's test server sent them on 2026-12-31.
    const result = await client({ confirmationMode: 'auto' }).handlePaymentLinkCallback(
      callback({
        oid: 'ORDER-CMI-GENERATED-1',
        ReturnOid: 'ORDER-CMI-GENERATED-1',
        'EXTRA.PAYMENTLINKTOKEN': '',
        'EXTRA.PAYMENTLINKTYPE': '',
        paymentLinkToken: TOKEN,
        linkType: 'MPL',
        paymentlink: 'true',
        islemtipi: 'PreAuth',
        'EXTRA.TRXDATE': '31/12/2026 12:41:51',
      }),
      { validateOrder: (p) => p.paymentLink?.token === TOKEN && p.amount === 350 },
    );
    assert.equal(result.response, 'ACTION=POSTAUTH');
    assert.equal(result.payment?.orderId, 'ORDER-CMI-GENERATED-1');
    assert.deepEqual(result.payment?.paymentLink, { token: TOKEN, type: 'multiple' });
  });

  it("reads CMI's real callback fields for a single-use link (linkType=SPL)", async () => {
    const result = await client({ confirmationMode: 'manual' }).handlePaymentLinkCallback(
      callback({ 'EXTRA.PAYMENTLINKTOKEN': '', 'EXTRA.PAYMENTLINKTYPE': '', paymentLinkToken: TOKEN, linkType: 'SPL' }),
      { validateOrder: accept },
    );
    assert.equal(result.response, 'APPROVED');
    assert.deepEqual(result.payment?.paymentLink, { token: TOKEN, type: 'single' });
  });

  it('an unknown linkType leaves the type out', async () => {
    const result = await client().handlePaymentLinkCallback(
      callback({ 'EXTRA.PAYMENTLINKTOKEN': '', 'EXTRA.PAYMENTLINKTYPE': '', paymentLinkToken: TOKEN, linkType: 'XYZ' }),
    );
    assert.deepEqual(result.payment?.paymentLink, { token: TOKEN });
  });

  it('a multiple-use link payment carries its own order ID and the link token', async () => {
    const result = await client({ confirmationMode: 'auto' }).handlePaymentLinkCallback(
      callback({ oid: 'CMI-GENERATED-0001', 'EXTRA.PAYMENTLINKTYPE': 'MULTIPLE_LINK_PAYMENT' }),
      { validateOrder: (p) => p.paymentLink?.token === TOKEN },
    );
    assert.equal(result.response, 'ACTION=POSTAUTH');
    assert.equal(result.payment?.orderId, 'CMI-GENERATED-0001');
    assert.deepEqual(result.payment?.paymentLink, { token: TOKEN, type: 'multiple' });
  });

  it('finds the link token whatever its prefix or case, and has none for other payments', async () => {
    const api = client();
    const plain = callback({ 'EXTRA.PAYMENTLINKTOKEN': '', 'EXTRA.PAYMENTLINKTYPE': '' });
    assert.equal((await api.handlePaymentLinkCallback(plain)).payment?.paymentLink, undefined);
    const other = callback({ 'EXTRA.PAYMENTLINKTOKEN': '', paymentlinktoken: 'TOK-2' });
    assert.deepEqual((await api.handlePaymentLinkCallback(other)).payment?.paymentLink, {
      token: 'TOK-2',
      type: 'single',
    });
  });
});

describe('handlePaymentLinkCallback: security', () => {
  it('refuses a callback signed with another key, altered, or without a hash', async () => {
    const api = client({ confirmationMode: 'auto' });
    const altered = callback();
    altered.amount = '1.00';
    const cases = [callback({}, 'another-store-key'), altered, { ...callback(), HASH: '' }, { oid: 'X', amount: '1' }];
    for (const body of cases) {
      const result = await api.handlePaymentLinkCallback(body, { validateOrder: accept });
      assert.equal(result.response, 'FAILURE');
      assert.equal(result.status, 'invalid');
      assert.equal(result.verified, false);
      assert.equal(result.payment, undefined, 'nothing from an unverified callback is returned');
    }
  });

  it('reads objects, URLSearchParams and FormData alike; a repeated field keeps its last value', async () => {
    const api = client({ confirmationMode: 'auto' });
    const signed = callback();
    const params = new URLSearchParams(signed);
    const form = new FormData();
    for (const [k, v] of Object.entries(signed)) form.append(k, v);
    for (const input of [signed, params, form]) {
      assert.equal((await api.handlePaymentLinkCallback(input, { validateOrder: accept })).response, 'ACTION=POSTAUTH');
    }
    // oid=EVIL&oid=<signed>: the hash covers the last value, and so does the result.
    const repeated = new URLSearchParams();
    repeated.append('oid', 'EVIL');
    for (const [k, v] of Object.entries(signed)) repeated.append(k, v);
    const result = await api.handlePaymentLinkCallback(repeated, { validateOrder: accept });
    assert.equal(result.payment?.orderId, 'INV-2026-0042');
    // Express array form of the same thing.
    const arrays = { ...signed, oid: ['EVIL', signed.oid] } as unknown as Record<string, unknown>;
    assert.equal(
      (await api.handlePaymentLinkCallback(arrays, { validateOrder: accept })).payment?.orderId,
      'INV-2026-0042',
    );
  });

  it('gives FAILURE for unreadable input instead of throwing', async () => {
    for (const input of [null, 'oid=1', 42, ['a']]) {
      const result = await client().handlePaymentLinkCallback(input as never);
      assert.equal(result.response, 'FAILURE');
      assert.equal(result.status, 'invalid');
    }
  });

  it("throws on a wrong setup: no storeKey, or 'auto' without validateOrder", async () => {
    await assert.rejects(client({ storeKey: undefined }).handlePaymentLinkCallback(callback()), /storeKey is required/);
    await assert.rejects(
      client({ confirmationMode: 'auto' }).handlePaymentLinkCallback(callback()),
      /'auto' but no validateOrder/,
    );
    await assert.rejects(
      client().handlePaymentLinkCallback(callback(), { validateOrder: 'yes' as never }),
      /validateOrder must be a function/,
    );
  });

  it('checks the settings like the Standard kit', () => {
    for (const mode of ['AUTO', 'Manual', undefined, null, '']) client({ confirmationMode: mode as never });
    for (const mode of ['automatic', 'POSTAUTH', 1]) {
      assert.throws(() => client({ confirmationMode: mode as never }), /Unsupported confirmation mode/);
    }
    for (const storeKey of ['   ', 42, {}]) {
      assert.throws(() => client({ storeKey: storeKey as never }), /storeKey must be a non-empty string/);
    }
    client({ storeKey: '' }); // left out
  });

  it('never shows or logs the store key', async () => {
    const api = client({ confirmationMode: 'auto' });
    assert.deepEqual(JSON.parse(JSON.stringify(api)), {
      apiUrl: 'https://testpayment.cmi.co.ma/fim/api',
      clientId: '600009201',
      password: '********',
      storeKey: '********',
      confirmationMode: 'auto',
    });
    assert.ok(!inspect(api).includes(STORE_KEY));
    assert.ok(!String(api).includes(STORE_KEY));

    const lines: string[] = [];
    const push = (...m: unknown[]) => lines.push(m.map(String).join(' '));
    configureLogger({ enabled: true, level: 'debug', sink: { debug: push, info: push, warn: push, error: push } });
    try {
      await api.handlePaymentLinkCallback(callback({}, 'wrong-key'), { validateOrder: accept });
      await api.handlePaymentLinkCallback(callback(), { validateOrder: () => Promise.reject(new Error('x')) });
      await client().handlePaymentLinkCallback(callback());
    } finally {
      configureLogger({ enabled: false });
    }
    assert.ok(lines.length > 0, 'something was logged');
    for (const line of lines) {
      assert.ok(!line.includes(STORE_KEY), `store key in: ${line}`);
      assert.ok(!line.includes(TOKEN), `link token in: ${line}`);
    }
  });
});

describe('Standard kit: callbacks report the payment link', () => {
  const gateway = () =>
    new CMIPaymentGateway({
      storeKey: STORE_KEY,
      clientId: '600009201',
      gatewayUrl: 'https://testpayment.cmi.co.ma/fim/est3Dgate',
      storetype: '3d_pay_hosting',
      trantype: 'PreAuth',
      confirmationMode: 'auto',
    });

  it('adds orderData.paymentLink for a link payment, approved or declined', () => {
    const approved = gateway().verifyCallback(callback());
    assert.equal(approved.status, 'ACTION=POSTAUTH');
    assert.deepEqual(approved.orderData?.paymentLink, { token: TOKEN, type: 'single' });
    const declined = gateway().verifyCallback(callback({ ProcReturnCode: '05' }));
    assert.equal(declined.status, 'DECLINED');
    assert.deepEqual(declined.orderData?.paymentLink, { token: TOKEN, type: 'single' });
  });

  it('leaves it out for a hosted page payment', () => {
    const result = gateway().verifyCallback(callback({ 'EXTRA.PAYMENTLINKTOKEN': '', 'EXTRA.PAYMENTLINKTYPE': '' }));
    assert.equal(result.success, true);
    assert.equal('paymentLink' in (result.orderData ?? {}), false);
  });

  it('gives the same answer as the API kit, except for a refused payment', async () => {
    // Refused by the bank: the Standard kit acknowledges it with APPROVED (CMI's reference
    // callback.php, kept for 2.1.0 merchants); payment link callbacks answer FAILURE.
    const cases: Array<[Record<string, string>, string, string]> = [
      [callback(), 'ACTION=POSTAUTH', 'ACTION=POSTAUTH'],
      [callback({ ProcReturnCode: '05' }), 'APPROVED', 'FAILURE'],
      [callback({}, 'wrong'), 'FAILURE', 'FAILURE'],
    ];
    for (const [body, expectedStandard, expectedApi] of cases) {
      const standard = gateway().createCallbackHandler({ validateOrder: accept });
      const fromStandard = standard.getResponse(await standard.handle(body)).body;
      const fromApi = (
        await client({ confirmationMode: 'auto' }).handlePaymentLinkCallback(body, { validateOrder: accept })
      ).response;
      assert.equal(fromStandard, expectedStandard);
      assert.equal(fromApi, expectedApi);
    }
  });

  it("the Standard kit answers FAILURE to a refused payment too with declinedResponse: 'FAILURE'", async () => {
    const standard = gateway().createCallbackHandler({ validateOrder: accept, declinedResponse: 'FAILURE' });
    const body = callback({ ProcReturnCode: '05' });
    assert.equal(standard.getResponse(await standard.handle(body)).body, 'FAILURE');
  });
});
