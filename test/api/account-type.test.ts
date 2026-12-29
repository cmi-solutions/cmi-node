/**
 * API kit: the optional accountType setting and its currency rule (the Standard kit's rule),
 * for payment links and partial refunds, against a fake CMI (an injected fetch).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { CMIApiClient } from '../../src/index.js';
import type { CMIApiConfig, CMIPaymentLinkRequest } from '../../src/index.js';
import { configureLogger } from '../../src/shared/logger/index.js';

configureLogger({ enabled: false });

const LINK_ANSWER = `<CC5Response><OrderId>INV-1</OrderId><Response>Approved</Response><ProcReturnCode>00</ProcReturnCode>
<Extra><PAYMENTLINKTYPE>SINGLE_LINK_PAYMENT</PAYMENTLINKTYPE><PAYMENTLINKTOKEN>T1</PAYMENTLINKTOKEN>
<PAYMENTLINKURL>https://testpayment.cmi.co.ma/fim/paymentLinkService?token=T1</PAYMENTLINKURL></Extra></CC5Response>`;
const REFUND_ANSWER = `<CC5Response><OrderId>INV-1</OrderId><Response>Approved</Response><ProcReturnCode>00</ProcReturnCode><Extra></Extra></CC5Response>`;

function client(accountType: unknown, sent: string[] = [], answer = LINK_ANSWER) {
  const fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    sent.push(new URLSearchParams(String(init?.body ?? '')).get('DATA') ?? '');
    return new Response(answer, { status: 200, headers: { 'Content-Type': 'text/xml' } });
  }) as typeof globalThis.fetch;
  const config = {
    apiUrl: 'https://testpayment.cmi.co.ma/fim/api',
    clientId: '600009201',
    username: 'api_user',
    password: 'S3cret-API-Passw0rd!',
    fetch,
    ...(accountType === undefined ? {} : { accountType }),
  } as CMIApiConfig;
  return new CMIApiClient(config);
}

const link = (currency?: string): CMIPaymentLinkRequest => ({
  type: 'single',
  orderId: 'INV-1',
  amount: '100',
  customer: { name: 'A', email: 'a@b.ma' },
  ...(currency === undefined ? {} : { currency }),
});

const currencyOf = (xml: string) => /<Currency>([^<]*)<\/Currency>/.exec(xml)?.[1];

describe('accountType setting', () => {
  it('accepts inshore and offshore, in any case, or nothing (left out, null or "")', () => {
    for (const value of [undefined, null, '', 'inshore', 'offshore', 'INSHORE', 'Offshore']) client(value);
  });

  it("refuses any other value with the Standard kit's message", () => {
    for (const value of ['onshore', 'both', ' inshore', 1, true, {}]) {
      assert.throws(
        () => client(value),
        /Unsupported account type: .*Supported types: inshore, offshore/,
        String(value),
      );
    }
  });

  it('shows the account type in JSON, never the password', () => {
    const api = client('Offshore');
    assert.deepEqual(JSON.parse(JSON.stringify(api)), {
      apiUrl: 'https://testpayment.cmi.co.ma/fim/api',
      clientId: '600009201',
      password: '********',
      accountType: 'offshore',
    });
    assert.ok(!inspect(api).includes('S3cret'));
    assert.equal(JSON.parse(JSON.stringify(client(undefined))).accountType, undefined);
  });
});

describe('currency rule: payment links', () => {
  it('no account type: any supported currency, default MAD (unchanged behaviour)', async () => {
    const sent: string[] = [];
    const api = client(undefined, sent);
    for (const currency of [undefined, 'MAD', 'EUR', '840']) await api.createPaymentLink(link(currency));
    assert.deepEqual(sent.map(currencyOf), ['504', '504', '978', '840']);
  });

  it('inshore: MAD only, MAD by default', async () => {
    const sent: string[] = [];
    const api = client('inshore', sent);
    for (const currency of [undefined, 'MAD', 'mad', '504']) await api.createPaymentLink(link(currency));
    assert.deepEqual(sent.map(currencyOf), ['504', '504', '504', '504']);
    for (const currency of ['EUR', '978', 'USD']) {
      await assert.rejects(api.createPaymentLink(link(currency)), /Inshore accounts only accept MAD/);
    }
    assert.equal(sent.length, 4, 'nothing refused was sent to CMI');
  });

  it('offshore: a currency other than MAD, which must be given', async () => {
    const sent: string[] = [];
    const api = client('offshore', sent);
    for (const currency of ['EUR', '978', 'usd']) await api.createPaymentLink(link(currency));
    assert.deepEqual(sent.map(currencyOf), ['978', '978', '840']);
    await assert.rejects(api.createPaymentLink(link()), /currency is required for an offshore account/);
    for (const currency of ['MAD', '504']) {
      await assert.rejects(api.createPaymentLink(link(currency)), /Offshore accounts cannot use MAD/);
    }
    assert.equal(sent.length, 3, 'nothing refused was sent to CMI');
  });

  it('refuses an unknown currency whatever the account type', async () => {
    for (const accountType of [undefined, 'inshore', 'offshore']) {
      await assert.rejects(client(accountType).createPaymentLink(link('XYZ')), /Unsupported currency: XYZ/);
    }
  });
});

describe('currency rule: partial refunds', () => {
  it('inshore: MAD only', async () => {
    const sent: string[] = [];
    const api = client('inshore', sent, REFUND_ANSWER);
    await api.refund({ orderId: 'INV-1', amount: '10' });
    await api.refund({ orderId: 'INV-1', amount: '10', currency: 'MAD' });
    assert.deepEqual(sent.map(currencyOf), ['504', '504']);
    await assert.rejects(
      api.refund({ orderId: 'INV-1', amount: '10', currency: 'EUR' }),
      /Inshore accounts only accept MAD/,
    );
  });

  it('offshore: currency required, not MAD', async () => {
    const sent: string[] = [];
    const api = client('offshore', sent, REFUND_ANSWER);
    await api.refund({ orderId: 'INV-1', amount: '10', currency: 'EUR' });
    assert.deepEqual(sent.map(currencyOf), ['978']);
    await assert.rejects(
      api.refund({ orderId: 'INV-1', amount: '10' }),
      /currency is required for an offshore account/,
    );
    await assert.rejects(
      api.refund({ orderId: 'INV-1', amount: '10', currency: '504' }),
      /Offshore accounts cannot use MAD/,
    );
  });

  it('full refunds, captures and voids send no currency, whatever the account type', async () => {
    for (const accountType of ['inshore', 'offshore']) {
      const sent: string[] = [];
      const api = client(accountType, sent, REFUND_ANSWER);
      await api.refund({ orderId: 'INV-1' });
      await api.postAuth({ orderId: 'INV-1' });
      await api.void({ orderId: 'INV-1' });
      assert.deepEqual(sent.map(currencyOf), [undefined, undefined, undefined]);
    }
  });
});
