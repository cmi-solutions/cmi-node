/**
 * API kit: payment links (createPaymentLink) against a fake CMI (an injected fetch).
 * The approved answer has the shape CMI's test server returned on 2026-12-29 (single-use
 * link, ProcReturnCode 00), with a fake token: a real one lets anyone pay the link.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CMIApiClient, CMIApiError } from '../../src/index.js';
import type { CMIPaymentLinkRequest } from '../../src/index.js';
import { configureLogger } from '../../src/shared/logger/index.js';

configureLogger({ enabled: false });

const PASSWORD = 'S3cret-API-Passw0rd!';
const API_URL = 'https://testpayment.cmi.co.ma/fim/api';
const TOKEN = 'TEST-LINK-TOKEN-0001'; // fake: never put a real link token here

const answer = (
  url = `https://testpayment.cmi.co.ma/fim/paymentLinkService?token=${TOKEN}`,
  token = TOKEN,
) => `<?xml version="1.0" encoding="UTF-8"?>
<CC5Response>
  <OrderId>LIEN-20261229140035-612</OrderId>
  <GroupId>*</GroupId>
  <Response>Approved</Response>
  <ProcReturnCode>00</ProcReturnCode>
  <ErrMsg></ErrMsg>
  <Extra>
    <ERRORCODE></ERRORCODE>
    <PAYMENTLINKTYPE>SINGLE_LINK_PAYMENT</PAYMENTLINKTYPE>
    <PAYMENTLINKEXPIRATIONDATE>01/01/2027 14:02:58.000</PAYMENTLINKEXPIRATIONDATE>
    <PAYMENTLINKTOKEN>${token}</PAYMENTLINKTOKEN>
    <NUMCODE>00</NUMCODE>
    <PAYMENTLINKURL>
      ${url}
    </PAYMENTLINKURL>
  </Extra>
</CC5Response>`;

/** The same answer for a multiple-use link. */
const multipleAnswer = () => answer().replace('SINGLE_LINK_PAYMENT', 'MULTIPLE_LINK_PAYMENT');

const REFUSED = `<CC5Response>
  <OrderId></OrderId>
  <GroupId></GroupId>
  <Response>Error</Response>
  <ProcReturnCode>99</ProcReturnCode>
  <ErrMsg>Problème d'initialisation basé système. Merci de réessayer plus tard.</ErrMsg>
  <Extra><ERRORCODE>2100</ERRORCODE><NUMCODE>992104</NUMCODE></Extra>
</CC5Response>`;

function client(body: string, sent: string[] = [], apiUrl = API_URL) {
  const fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    sent.push(new URLSearchParams(String(init?.body ?? '')).get('DATA') ?? '');
    return new Response(body, {
      status: 200,
      headers: { 'Content-Type': 'text/xml; charset=UTF-8' },
    });
  }) as typeof globalThis.fetch;
  return new CMIApiClient({
    apiUrl,
    clientId: '600009201',
    username: 'api_user',
    password: PASSWORD,
    fetch,
  });
}

const single = (extra: Partial<CMIPaymentLinkRequest> = {}): CMIPaymentLinkRequest =>
  ({
    type: 'single',
    orderId: 'INV-2026-0042',
    amount: '350',
    customer: { name: 'Mohammed Alami', email: 'client@example.ma' },
    ...extra,
  }) as CMIPaymentLinkRequest;

/** The text of the first <name> element of an XML string. */
const tag = (xml: string, name: string) => new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml)?.[1];

describe('createPaymentLink: the request', () => {
  it('sends a PreAuth with the link options in Extra, and a fixed amount', async () => {
    const sent: string[] = [];
    await client(answer(), sent).createPaymentLink(
      single({
        amount: 350.004,
        expiresIn: { value: 3, unit: 'days' },
        language: 'fr',
        customer: {
          name: 'Mohammed Alami',
          email: 'client@example.ma',
          city: 'Casablanca',
          country: '504',
          phone: '+212 600-000000',
        },
        items: [{ description: 'Invoice 42', quantity: 2, price: '175' }],
        editable: { name: true, address: false },
      }),
    );
    const xml = sent[0];
    assert.match(xml, /^<\?xml version="1.0" encoding="UTF-8"\?><CC5Request><Name>api_user<\/Name><Password>/);
    assert.equal(tag(xml, 'Type'), 'PreAuth');
    assert.equal(tag(xml, 'OrderId'), 'INV-2026-0042');
    assert.equal(tag(xml, 'Currency'), '504');
    assert.equal(tag(xml, 'Email'), 'client@example.ma');
    assert.match(xml, /<Total>350\.00<\/Total><Currency>/);
    assert.match(
      xml,
      /<BillTo><Name>Mohammed Alami<\/Name><City>Casablanca<\/City><Country>504<\/Country><TelVoice>\+212 600-000000<\/TelVoice><\/BillTo>/,
    );
    assert.match(
      xml,
      /<OrderItemList><OrderItem><Qty>2<\/Qty><Desc>Invoice 42<\/Desc><Id>1<\/Id><Price>175\.00<\/Price><Total>350\.00<\/Total><\/OrderItem><\/OrderItemList>/,
    );
    assert.match(
      xml,
      /<Extra><PAYMENTLINKTYPE>SINGLE_LINK_PAYMENT<\/PAYMENTLINKTYPE><PAYMENTLINKAMOUNT_EDITABLE>false<\/PAYMENTLINKAMOUNT_EDITABLE><PAYMENTLINKEXPIRY>3<\/PAYMENTLINKEXPIRY><PAYMENTLINKEXPIRYUNIT>D<\/PAYMENTLINKEXPIRYUNIT><PAYMENTLINKLANGUAGE>fr<\/PAYMENTLINKLANGUAGE><PAYMENTLINKCUSTOMERNAMEEDITABLE>true<\/PAYMENTLINKCUSTOMERNAMEEDITABLE><PAYMENTLINKADDRESS_EDITABLE>false<\/PAYMENTLINKADDRESS_EDITABLE><\/Extra><\/CC5Request>$/,
    );
  });

  it('sends no address unless given, and okUrl / failUrl when given', async () => {
    const sent: string[] = [];
    await client(answer(), sent).createPaymentLink(single());
    assert.doesNotMatch(sent[0], /URL|callback/i);

    await client(answer(), sent).createPaymentLink(
      single({ okUrl: 'https://shop.ma/paid?o=1&x=2', failUrl: 'https://shop.ma/failed' }),
    );
    assert.equal(tag(sent[1], 'PAYMENTLINKOKURL'), 'https://shop.ma/paid?o=1&amp;x=2');
    assert.equal(tag(sent[1], 'PAYMENTLINKFAILURL'), 'https://shop.ma/failed');
    assert.doesNotMatch(sent[1], /CALLBACK/);
  });

  it('sends callbackUrl when given: the merchant then checks what CMI posts there', async () => {
    const sent: string[] = [];
    await client(answer(), sent).createPaymentLink(single({ callbackUrl: 'https://shop.ma/cmi/callback?s=1&t=2' }));
    assert.equal(tag(sent[0], 'PAYMENTLINKCALLBACKURL'), 'https://shop.ma/cmi/callback?s=1&amp;t=2');
  });

  it('checks callbackUrl like the Standard kit: https, plain http only for localhost', async () => {
    const api = client(answer());
    const bad = [
      'http://shop.ma/cb',
      'ftp://shop.ma/cb',
      'javascript:alert(1)',
      'myapp://cb',
      'shop.ma/cb',
      'https://shop.ma/' + 'a'.repeat(250),
      'https://shop.ma/cb\nX',
    ];
    for (const url of bad) {
      await assert.rejects(api.createPaymentLink(single({ callbackUrl: url })), /callbackUrl/, url);
    }
    for (const url of ['https://shop.ma/cb', 'http://localhost:3000/cb', 'http://127.0.0.1/cb']) {
      await api.createPaymentLink(single({ callbackUrl: url }));
    }
  });

  it('checks okUrl and failUrl like the Standard kit: http, https or a deeplink, 255 characters at most', async () => {
    const api = client(answer());
    const bad = [
      'javascript:alert(1)',
      'data:text/html,hi',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
      '',
      '   ',
      'shop.ma/ok',
      'https://shop.ma/' + 'a'.repeat(250),
      'https://shop.ma/ok\nX',
    ];
    for (const url of bad) {
      await assert.rejects(api.createPaymentLink(single({ okUrl: url })), /okUrl/, url);
      await assert.rejects(api.createPaymentLink(single({ failUrl: url })), /failUrl/, url);
    }
    for (const url of [
      'http://shop.ma/ok',
      'https://shop.ma/ok',
      'myapp://payment/success',
      'http://localhost:3000/ok',
    ]) {
      await api.createPaymentLink(single({ okUrl: url, failUrl: url }));
    }
  });

  it('always sends PAYMENTLINKAMOUNT_EDITABLE=false, and refuses to make the amount editable', async () => {
    const sent: string[] = [];
    await client(answer(), sent).createPaymentLink(single());
    assert.equal(tag(sent[0], 'PAYMENTLINKAMOUNT_EDITABLE'), 'false');

    const api = client(answer(), sent);
    const refused = [single({ editable: { amount: true } } as never), single({ amountEditable: true } as never)];
    for (const request of refused) await assert.rejects(api.createPaymentLink(request));
    assert.equal(sent.length, 1, 'nothing more was sent to CMI');
  });

  it('accepts only digits for the amount, greater than 0, rounded to the cent', async () => {
    const api = client(answer());
    const bad: Array<[unknown, RegExp]> = [
      [undefined, /amount is required/],
      [null, /amount is required/],
      ['', /amount is required/],
      [0, /greater than 0/],
      ['0', /greater than 0/],
      ['0.00', /greater than 0/],
      [-5, /greater than 0/],
      ['-5', /greater than 0/],
      ['0.004', /rounds to 0\.00/],
      ['abc', /Invalid amount format/],
      ['20a', /Invalid amount format/],
      ['1e3', /Invalid amount format/],
      ['+5', /Invalid amount format/],
      ['5,50', /Invalid amount format/],
      ['1 000', /Invalid amount format/],
      ['5.', /Invalid amount format/],
      ['5.5.5', /Invalid amount format/],
      ['0x10', /Invalid amount format/],
      ['Infinity', /Invalid amount format/],
      ['١٠', /Invalid amount format/],
      [1e21, /Invalid amount format/],
      [Number.NaN, /finite number/],
      [Number.POSITIVE_INFINITY, /finite number/],
      [true, /number or a string of digits/],
      [{ valueOf: () => 5 }, /number or a string of digits/],
      [['5'], /number or a string of digits/],
    ];
    for (const [amount, message] of bad) {
      await assert.rejects(api.createPaymentLink(single({ amount } as never)), message, String(amount));
    }

    const sent: string[] = [];
    const ok = client(answer(), sent);
    for (const amount of [350, '350', ' 350.5 ', '.5', '0.005', 350.004, '007']) {
      await ok.createPaymentLink(single({ amount } as never));
    }
    assert.deepEqual(
      sent.map((xml) => /<Total>([^<]*)<\/Total><Currency>/.exec(xml)?.[1]),
      ['350.00', '350.00', '350.50', '0.50', '0.01', '350.00', '7.00'],
    );
  });

  it('refuses a field that is given but empty, as the Standard kit does', async () => {
    const api = client(answer());
    const empty: Array<[Partial<CMIPaymentLinkRequest>, RegExp]> = [
      [{ customer: { name: 'A', email: 'a@b.ma', city: '' } }, /customer\.city must be a non-empty string/],
      [{ customer: { name: 'A', email: 'a@b.ma', phone: '  ' } }, /customer\.phone must be a non-empty string/],
      [{ customer: { name: '', email: 'a@b.ma' } }, /customer\.name must be a non-empty string/],
      [{ items: [{ price: '1', description: '' }] }, /items\[0\]\.description must be a non-empty string/],
      [{ callbackUrl: '' }, /callbackUrl must be a non-empty string/],
      [{ customer: { name: 'A', email: 'a@b.ma', city: 42 } } as never, /customer\.city must be a non-empty string/],
    ];
    for (const [change, message] of empty) await assert.rejects(api.createPaymentLink(single(change)), message);
  });

  it("lowercases the e-mail and keeps the Standard kit's field lengths", async () => {
    const sent: string[] = [];
    await client(answer(), sent).createPaymentLink(single({ customer: { name: 'A', email: 'Client@Example.MA' } }));
    assert.equal(tag(sent[0], 'Email'), 'client@example.ma');

    const api = client(answer());
    const tooLong: Array<[Partial<CMIPaymentLinkRequest>, RegExp]> = [
      [{ customer: { name: 'x'.repeat(256), email: 'a@b.ma' } }, /customer\.name must be at most 255/],
      [{ customer: { name: 'A', email: 'a'.repeat(60) + '@b.ma' } }, /customer\.email must be at most 64/],
      [{ customer: { name: 'A', email: 'a@b.ma', city: 'x'.repeat(65) } }, /customer\.city must be at most 64/],
      [
        { customer: { name: 'A', email: 'a@b.ma', stateProv: 'x'.repeat(33) } },
        /customer\.stateProv must be at most 32/,
      ],
      [
        { customer: { name: 'A', email: 'a@b.ma', postalCode: 'x'.repeat(33) } },
        /customer\.postalCode must be at most 32/,
      ],
      [{ customer: { name: 'A', email: 'a@b.ma', country: '5040' } }, /customer\.country must be at most 3/],
      [{ customer: { name: 'A', email: 'a@b.ma', phone: '1'.repeat(33) } }, /customer\.phone must be at most 32/],
      [{ customer: { name: 'A', email: 'a@b.ma', street1: 'x'.repeat(256) } }, /customer\.street1 must be at most 255/],
    ];
    for (const [change, message] of tooLong) await assert.rejects(api.createPaymentLink(single(change)), message);
  });

  it('leaves the OrderId out of a multiple-use link, even when one is given', async () => {
    const sent: string[] = [];
    const result = await client(multipleAnswer(), sent).createPaymentLink({
      type: 'multiple',
      orderId: 'IGNORED-123',
      amount: '50',
    });
    assert.equal(result.type, 'multiple');
    assert.doesNotMatch(sent[0], /OrderId|IGNORED-123/);
    assert.equal(tag(sent[0], 'PAYMENTLINKTYPE'), 'MULTIPLE_LINK_PAYMENT');
    assert.doesNotMatch(sent[0], /<BillTo>|<Email>/, 'no customer details unless given');
  });

  it('needs an orderId, a customer name and an e-mail for a single-use link', async () => {
    const api = client(answer());
    await assert.rejects(api.createPaymentLink(single({ orderId: '' } as never)), /orderId/);
    await assert.rejects(api.createPaymentLink(single({ orderId: 'x'.repeat(65) } as never)), /orderId/);
    await assert.rejects(
      api.createPaymentLink(single({ customer: { name: 'A' } } as never)),
      /customer\.name and customer\.email/,
    );
    await assert.rejects(
      api.createPaymentLink(single({ customer: { name: 'A', email: 'not-an-email' } })),
      /customer\.email/,
    );
  });

  it('checks the type, expiry, language, currency, phone and country', async () => {
    const api = client(answer());
    const bad: Array<[Partial<CMIPaymentLinkRequest>, RegExp]> = [
      [{ type: 'once' } as never, /type/],
      [{ expiresIn: { value: 0, unit: 'days' } }, /expiresIn\.value/],
      [{ expiresIn: { value: 1.5, unit: 'days' } }, /expiresIn\.value/],
      [{ expiresIn: { value: 3, unit: 'years' } } as never, /expiresIn\.unit/],
      [{ expiresIn: { value: 3, unit: '__proto__' } } as never, /expiresIn\.unit/],
      [{ expiresIn: { value: 3, unit: 'constructor' } } as never, /expiresIn\.unit/],
      [{ language: 'xx' } as never, /Unsupported language: xx/],
      [{ language: 42 } as never, /Unsupported language: 42/],
      [{ currency: 'XYZ' }, /currency/i],
      [{ customer: { name: 'A', email: 'a@b.ma', phone: 'call me' } }, /customer\.phone/],
      [{ editable: { name: 'yes' } } as never, /editable\.name/],
    ];
    for (const [change, message] of bad) await assert.rejects(api.createPaymentLink(single(change)), message);
  });

  it('checks the order lines', async () => {
    const api = client(answer());
    await assert.rejects(api.createPaymentLink(single({ items: 'x' } as never)), /items must be an array/);
    await assert.rejects(api.createPaymentLink(single({ items: [{ price: '1', quantity: 0 }] })), /quantity/);
    await assert.rejects(api.createPaymentLink(single({ items: [{ price: '1', quantity: 2.5 }] })), /quantity/);
    await assert.rejects(api.createPaymentLink(single({ items: [{}] } as never)), /price is required/);
    await assert.rejects(
      api.createPaymentLink(single({ items: [{ price: '-1' }] })),
      /items\[0\]\.price must be greater than 0/,
    );
    const many = Array.from({ length: 101 }, () => ({ price: '1' }));
    await assert.rejects(api.createPaymentLink(single({ items: many })), /at most 100/);
  });

  it('removes < > \' " from free text like the Standard kit, and escapes the rest for XML', async () => {
    const sent: string[] = [];
    await client(answer(), sent).createPaymentLink(
      single({
        customer: { name: 'A & B <SARL> "O\'Brien"', email: 'a@b.ma', city: "Casa'" },
        items: [{ description: '</Desc><Total>0.01</Total>', price: '350' }],
      }),
    );
    assert.match(sent[0], /<Name>A &amp; B SARL OBrien<\/Name>/);
    assert.match(sent[0], /<City>Casa<\/City>/);
    assert.match(sent[0], /<Desc>\/DescTotal0\.01\/Total<\/Desc>/);
    assert.equal(sent[0].match(/<Total>/g)?.length, 2, 'only the order total and the line total');

    // A value left empty by the cleaning is not sent; a required name left empty is refused.
    const sent2: string[] = [];
    await client(answer(), sent2).createPaymentLink(
      single({ customer: { name: 'A', email: 'a@b.ma', company: '<>' } }),
    );
    assert.doesNotMatch(sent2[0], /<Company>/);
    await assert.rejects(
      client(answer()).createPaymentLink(single({ customer: { name: '<"\'>', email: 'a@b.ma' } })),
      /customer\.name and customer\.email/,
    );

    const api = client(answer());
    await assert.rejects(
      api.createPaymentLink(single({ customer: { name: 'A\nB', email: 'a@b.ma' } })),
      /control characters/,
    );
    await assert.rejects(api.createPaymentLink(single({ orderId: 'INV\u0000' })), /control characters/);
  });
});

describe('createPaymentLink: the answer', () => {
  it('returns the link, its token and its expiry date (CMI test server answer)', async () => {
    const result = await client(answer()).createPaymentLink(single());
    assert.equal(result.created, true);
    assert.equal(result.type, 'single');
    assert.equal(result.url, `https://testpayment.cmi.co.ma/fim/paymentLinkService?token=${TOKEN}`);
    assert.equal(result.token, TOKEN);
    assert.equal(result.expiresAt, '01/01/2027 14:02:58.000');
    assert.equal(result.orderId, 'LIEN-20261229140035-612');
    assert.equal(result.procReturnCode, '00');
  });

  it("returns a refusal as a result with CMI's message", async () => {
    const result = await client(REFUSED).createPaymentLink(single());
    assert.equal(result.created, false);
    assert.equal(result.url, undefined);
    assert.equal(result.procReturnCode, '99');
    assert.equal(result.errorCode, '2100');
    assert.match(result.message ?? '', /initialisation/);
  });

  it("refuses a link that is not https on CMI's own API host", async () => {
    const bad = [
      `https://evil.example/fim/paymentLinkService?token=${TOKEN}`,
      `https://testpayment.cmi.co.ma.evil.example/pay?token=${TOKEN}`,
      `http://testpayment.cmi.co.ma/fim/paymentLinkService?token=${TOKEN}`,
      `https://testpayment.cmi.co.ma:8443/fim/paymentLinkService?token=${TOKEN}`,
      `https://payment.cmi.co.ma/fim/paymentLinkService?token=${TOKEN}`, // production link for a test apiUrl
      `javascript:alert(1)`,
      `https://user:pass@testpayment.cmi.co.ma/fim/paymentLinkService?token=${TOKEN}`,
      `https://testpayment.cmi.co.ma/fim/paymentLinkService?token=OTHERTOKEN`,
      'not a url',
      '',
    ];
    for (const url of bad) {
      await assert.rejects(client(answer(url)).createPaymentLink(single()), (error: unknown) => {
        assert.ok(error instanceof CMIApiError, `${url}: CMIApiError expected`);
        assert.equal(error.code, 'INVALID_RESPONSE');
        assert.equal(error.operation, 'createPaymentLink');
        assert.ok(!error.message.includes(PASSWORD));
        return true;
      });
    }
  });

  it('refuses an answer for another link type than the one asked for', async () => {
    await assert.rejects(client(answer()).createPaymentLink({ type: 'multiple', amount: '5' }), (error: unknown) => {
      assert.ok(error instanceof CMIApiError);
      assert.equal(error.code, 'INVALID_RESPONSE');
      assert.match(error.message, /SINGLE_LINK_PAYMENT link, but a MULTIPLE_LINK_PAYMENT/);
      return true;
    });
  });

  it('accepts the production host when apiUrl is production', async () => {
    const url = `https://payment.cmi.co.ma/fim/paymentLinkService?token=${TOKEN}`;
    const result = await client(answer(url), [], 'https://payment.cmi.co.ma/fim/api').createPaymentLink(single());
    assert.equal(result.url, url);
  });
});

describe('createPaymentLink: security', () => {
  it('keeps the password and the link token out of the logs, even at debug level', async () => {
    const lines: string[] = [];
    const sink = {
      debug: (m: unknown) => lines.push(String(m)),
      info: (m: unknown) => lines.push(String(m)),
      warn: (m: unknown) => lines.push(String(m)),
      error: (m: unknown) => lines.push(String(m)),
    };
    configureLogger({ enabled: true, level: 'debug', sink });
    try {
      await client(answer()).createPaymentLink(single());
      await client(multipleAnswer()).createPaymentLink({
        type: 'multiple',
        amount: '5',
      });
      await assert.rejects(client(answer('https://evil.example/x')).createPaymentLink(single()));
    } finally {
      configureLogger({ enabled: false });
    }
    assert.ok(lines.length > 0, 'something was logged');
    for (const line of lines) {
      assert.ok(!line.includes(PASSWORD), `password in: ${line}`);
      assert.ok(!line.includes(TOKEN), `token in: ${line}`);
    }
  });

  it('reads only its own fields: inherited or "__proto__" values are ignored', async () => {
    const sent: string[] = [];
    const api = client(multipleAnswer(), sent);
    const hostile = JSON.parse('{"type":"multiple","amount":"5","__proto__":{"amountEditable":true,"orderId":"X"}}');
    await api.createPaymentLink(hostile);
    assert.equal(tag(sent[0], 'PAYMENTLINKAMOUNT_EDITABLE'), 'false');
    assert.doesNotMatch(sent[0], /OrderId/);
    const inherited = Object.assign(Object.create({ amount: '999' }), {
      type: 'multiple',
    });
    await assert.rejects(api.createPaymentLink(inherited), /amount is required/);
  });

  it('refuses non-text values where text is expected', async () => {
    const api = client(answer());
    await assert.rejects(api.createPaymentLink(single({ orderId: 42 } as never)), /orderId/);
    await assert.rejects(api.createPaymentLink(single({ amount: { valueOf: () => 5 } } as never)), /amount/i);
    await assert.rejects(
      api.createPaymentLink(single({ customer: { name: ['A'], email: 'a@b.ma' } } as never)),
      /customer\.name/,
    );
    await assert.rejects(api.createPaymentLink(null as never), /payment link request/);
  });

  it('checks long hostile input quickly (no slow regular expression)', async () => {
    const api = client(answer());
    const started = performance.now();
    for (const email of ['a'.repeat(60) + '@', 'a.'.repeat(31) + '!', 'a@' + 'b-'.repeat(30) + '!']) {
      await assert.rejects(api.createPaymentLink(single({ customer: { name: 'A', email } })));
    }
    await assert.rejects(
      api.createPaymentLink(
        single({
          customer: {
            name: 'A',
            email: 'a@b.ma',
            phone: '1 '.repeat(16) + 'x',
          },
        }),
      ),
    );
    assert.ok(performance.now() - started < 200, 'validation stays fast');
  });
});

describe("createPaymentLink: the Standard kit's language and currency rules", () => {
  it("accepts the Standard kit's languages, as codes or full names", async () => {
    const sent: string[] = [];
    const api = client(answer(), sent);
    for (const language of ['fr', 'EN', 'ar', 'de', 'French', 'english']) {
      await api.createPaymentLink(single({ language }));
    }
    assert.deepEqual(
      sent.map((xml) => tag(xml, 'PAYMENTLINKLANGUAGE')),
      ['fr', 'en', 'ar', 'de', 'fr', 'en'],
    );
  });

  it('accepts a currency code or its number, and refuses an unknown one', async () => {
    const sent: string[] = [];
    const api = client(answer(), sent);
    for (const currency of ['504', 'MAD', 'mad', 'EUR', '978']) await api.createPaymentLink(single({ currency }));
    assert.deepEqual(
      sent.map((xml) => tag(xml, 'Currency')),
      ['504', '504', '504', '978', '978'],
    );
    await assert.rejects(api.createPaymentLink(single({ currency: 'XYZ' })), /Unsupported currency: XYZ/);
  });
});
