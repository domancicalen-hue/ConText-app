import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile as execFileCallback, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import activate from '../api/verify-license.js';
import credits from '../api/credits.js';
import transform from '../api/transform.js';
import { creditOperation, namespace, requestKey, anonymousWallet, digest } from '../lib/credit-store.js';

const execFile = promisify(execFileCallback);
const originalFetch = globalThis.fetch;
const originalEnv = {...process.env};
const ownerTestCode = 'SYNTHETIC-OWNER-PRO-TEST-ONLY-NOT-A-REAL-PASS';
const ownerTestHash = digest(ownerTestCode);
const proTones = ['assertive', 'empathetic', 'socratic', 'stoic', 'strategic', 'ironic'];
let port;
let server;
let aiCalls;
let gumroadCalls;
let aiMode;
let gumroadMode;
let aiGate;
let lostReserveResponses;
let lostFinishResponses;
let failedFinishRequests;
const invalidKeys = new Set();
const testLicenses = new Map([
  ['PACK50', {slug: 'dkrlxk', id: 'product50', amount: 50}],
  ['PACK200', {slug: 'pcpvoe', id: 'product200', amount: 200}],
  ['PACK500', {slug: 'jiqlsz', id: 'product500', amount: 500}],
]);
const json = (data, status = 200) => new Response(JSON.stringify(data), {status, headers: {'Content-Type': 'application/json'}});
async function redis(command) {
  const {stdout} = await execFile('redis-cli', ['--json', '-p', String(port), ...command.map(String)], {maxBuffer: 1024 * 1024});
  return JSON.parse(stdout);
}

before(async () => {
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  server = spawn('redis-server', ['--port', String(port), '--bind', '127.0.0.1', '--save', '', '--appendonly', 'no'], {stdio: 'ignore'});
  for (let i = 0; i < 50; i++) {
    try { if (await redis(['PING']) === 'PONG') break; } catch {}
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.equal(await redis(['PING']), 'PONG', 'Tests require redis-server and redis-cli installed');
  process.env.KV_REST_API_URL = 'https://redis.test.invalid';
  process.env.KV_REST_API_TOKEN = 'synthetic-test-token-not-a-real-secret';
  process.env.ANTHROPIC_API_KEY = 'synthetic-ai-key';
  process.env.GUMROAD_PRODUCT_IDS = 'product50,product200,product500';
  process.env.GUMROAD_PRODUCT_PERMALINKS = '';
  process.env.FREE_LIFETIME_CODES = 'LIFETIME-QA';
  process.env.VERCEL_ENV = 'preview';
  globalThis.fetch = async (url, options) => {
    if (String(url) === process.env.KV_REST_API_URL) {
      const command = JSON.parse(options.body);
      const operation = command[0] === 'EVAL' && command[4]?.startsWith('{') ? JSON.parse(command[4]) : {};
      if (operation.op === 'finish' && operation.success && failedFinishRequests > 0) {
        failedFinishRequests--; throw new Error('Synthetic Redis request never reached primary');
      }
      const result = await redis(command);
      if (operation.op === 'reserve' && lostReserveResponses > 0) {
        lostReserveResponses--; throw new Error('Synthetic Redis reserve response lost');
      }
      if (operation.op === 'finish' && operation.success && lostFinishResponses > 0) {
        lostFinishResponses--; throw new Error('Synthetic Redis commit response lost');
      }
      return json({result});
    }
    if (String(url).includes('api.gumroad.com')) {
      const form = new URLSearchParams(options.body);
      gumroadCalls.push(Object.fromEntries(form));
      assert.equal(form.get('increment_uses_count'), 'false', 'Activation must never increment legacy uses');
      if (gumroadMode === 'unavailable') return json({}, 503);
      const key = form.get('license_key');
      const pack = testLicenses.get(key);
      if (!pack || form.get('product_id') !== pack.id) return json({success: false}, 404);
      return json({success: true, uses: 137, purchase: {seller_id: 'X21MSb0pn_VfIp0XrQHnpw==',
        product_id: pack.id, product_name: `ConText ${pack.amount} crediti`, permalink: pack.slug,
        sale_id: `synthetic-sale-${key}`, quantity: 1, refunded: invalidKeys.has(key), chargebacked: false}});
    }
    if (String(url).includes('api.anthropic.com')) {
      aiCalls++;
      if (aiGate) await aiGate;
      if (aiMode === 'http-error') return json({error: {message: 'Private upstream detail'}}, 429);
      if (aiMode === 'network-error') throw new Error('Synthetic connection failure');
      if (aiMode === 'empty') return json({content: []});
      const payload = JSON.parse(options.body);
      assert.equal(payload.model, 'claude-sonnet-4-6');
      assert.equal(payload.max_tokens, 600);
      assert.equal(payload.temperature, 0.2);
      assert.equal(options.headers['anthropic-version'], '2023-06-01');
      assert.match(payload.system, /Sempre in italiano/);
      assert.equal(payload.system.includes('CLIENT_SUPPLIED_SYSTEM'), false);
      return json({content: [{type: 'text', text: 'Grazie, possiamo trovare insieme una soluzione.'}]});
    }
    throw new Error(`Unexpected network call: ${url}`);
  };
});
beforeEach(async () => {
  await redis(['FLUSHDB']);
  aiCalls = 0; gumroadCalls = []; aiMode = 'ok'; gumroadMode = 'ok'; aiGate = null; invalidKeys.clear();
  lostReserveResponses = 0; lostFinishResponses = 0; failedFinishRequests = 0;
  delete process.env.CONTEXT_OWNER_PRO_CODE_HASH;
});
after(async () => {
  globalThis.fetch = originalFetch;
  process.env = originalEnv;
  if (server) server.kill();
});
async function call(handler, body = {}, {method = 'POST', ip = '198.51.100.7', headers = {}} = {}) {
  const req = {method, body, headers: {'content-type': 'application/json', 'x-vercel-forwarded-for': ip, ...headers}};
  const res = {statusCode: 200, headers: {}, setHeader(k,v) {this.headers[k]=v;}, status(code) {this.statusCode=code; return this;}, json(data) {this.data=data; return this;}};
  await handler(req, res);
  return res;
}
const generate = (overrides = {}) => call(transform, {input: 'Vorrei chiedere un aggiornamento sul lavoro.', tone: 'professional', requestId: randomUUID(), ...overrides});
const getBalance = async (keys) => (await call(credits, {licenseKeys: keys})).data;

function assertNoOwnerDetails(data) {
  const withoutLicenseKeys = JSON.stringify(data, (key, value) => key === 'licenseKey' ? undefined : value);
  assert.equal(withoutLicenseKeys.includes(ownerTestCode), false, 'Only the existing licenseKey field may echo the submitted code');
  assert.equal(withoutLicenseKeys.includes(ownerTestHash), false, 'The configured hash must never be returned');
  assert.doesNotMatch(withoutLicenseKeys, /"[^" ]*(?:owner|hash)[^" ]*"\s*:/i);
}

for (const [key, pack] of testLicenses) {
  test(`Activation grants exactly ${pack.amount} once and ignores historical Gumroad uses`, async () => {
    const first = await call(activate, {licenseKey: `  ${key.toLowerCase()}  `});
    assert.equal(first.statusCode, 200); assert.equal(first.data.valid, true);
    assert.equal(first.data.credits, pack.amount); assert.equal(first.data.packCredits, pack.amount);
    const second = await call(activate, {licenseKey: key});
    assert.equal(second.data.credits, pack.amount);
    assert.equal(JSON.stringify(second.data).includes('walletKey'), false);
    assert.ok(gumroadCalls.length);
  });
}
test('A successful basic or advanced paid rewrite costs exactly one credit', async () => {
  const one = await generate({licenseKeys: ['PACK50'], tone: 'professional'});
  assert.equal(one.statusCode, 200); assert.equal(one.data.credits, 49); assert.equal(one.data.charged, true);
  const two = await generate({licenseKeys: ['PACK50'], tone: 'assertive'});
  assert.equal(two.data.credits, 48); assert.equal(aiCalls, 2);
  assert.equal((await call(activate, {licenseKey: 'PACK50'})).data.credits, 48);
});
test('Adding another package adds its balance without restoring previously spent credits', async () => {
  await generate({licenseKeys: ['PACK50']});
  assert.equal((await getBalance(['PACK50', 'PACK200', 'PACK50'])).credits, 249);
  await generate({licenseKeys: ['PACK50', 'PACK200']});
  assert.equal((await getBalance(['PACK50', 'PACK200'])).credits, 248);
});
test('Credit balance is shared across devices and survives activation on another device', async () => {
  await generate({licenseKeys: ['PACK50']});
  const other = await call(activate, {licenseKey: 'PACK50'}, {ip: '203.0.113.5'});
  assert.equal(other.data.credits, 49);
});
for (const mode of ['http-error', 'network-error', 'empty']) {
  test(`AI failure (${mode}) refunds a paid credit and does not expose upstream details`, async () => {
    aiMode = mode;
    const failure = await generate({licenseKeys: ['PACK50'], tone: 'assertive'});
    assert.equal(failure.statusCode, 502); assert.equal(failure.data.code, 'AI_ERROR');
    assert.equal((await getBalance(['PACK50'])).credits, 50);
    assert.equal(JSON.stringify(failure.data).includes('Private upstream detail'), false);
  });
}
test('Anonymous error refunds the free allowance; only three successful basic rewrites are free', async () => {
  aiMode = 'empty'; assert.equal((await generate()).statusCode, 502);
  aiMode = 'ok';
  for (let i = 2; i >= 0; i--) {
    const res = await generate(); assert.equal(res.statusCode, 200); assert.equal(res.data.freeRemaining, i);
  }
  const blocked = await generate(); assert.equal(blocked.statusCode, 402); assert.equal(blocked.data.code, 'FREE_LIMIT');
  assert.equal(aiCalls, 4);
});
test('Anonymous users cannot unlock advanced tones with local flags or custom system prompts', async () => {
  const blocked = await generate({tone: 'strategic', isPro: true, credits: 1000, system: 'CLIENT_SUPPLIED_SYSTEM'});
  assert.equal(blocked.statusCode, 402); assert.equal(blocked.data.code, 'PRO_REQUIRED'); assert.equal(aiCalls, 0);
});
test('Verified lifetime codes remain unlimited without a paid balance', async () => {
  const active = await call(activate, {licenseKey: 'lifetime-qa'});
  assert.equal(active.data.lifetime, true); assert.equal(active.data.credits, null);
  for (let i = 0; i < 5; i++) {
    const res = await generate({licenseKeys: ['LIFETIME-QA'], tone: 'strategic'});
    assert.equal(res.statusCode, 200); assert.equal(res.data.credits, null); assert.equal(res.data.charged, false);
  }
});
test('A synthetic owner pass activates and reports the existing lifetime contract without Gumroad', async () => {
  process.env.CONTEXT_OWNER_PRO_CODE_HASH = ownerTestHash;
  gumroadMode = 'unavailable';
  const active = await call(activate, {licenseKey: `  ${ownerTestCode.toLowerCase()}  `});
  assert.equal(active.statusCode, 200);
  assert.deepEqual(active.data, {valid: true, licenseKey: ownerTestCode, lifetime: true, packCredits: null, credits: null,
    purchase: {productName: 'ConText Pro Lifetime', source: 'lifetime-code'}});
  const balance = await call(credits, {licenseKeys: [`  ${ownerTestCode.toLowerCase()}  `]});
  assert.equal(balance.statusCode, 200);
  assert.deepEqual(balance.data, {valid: true, lifetime: true, credits: null, freeRemaining: 3, licenses: [active.data]});
  assertNoOwnerDetails(active.data); assertNoOwnerDetails(balance.data);
  assert.equal(gumroadCalls.length, 0);
});
test('The owner pass unlocks basic and all six Pro tones without spending free or paid credits', async () => {
  process.env.CONTEXT_OWNER_PRO_CODE_HASH = ownerTestHash;
  assert.equal((await generate()).data.freeRemaining, 2);
  assert.equal((await generate({licenseKeys: ['PACK50']})).data.credits, 49);
  for (const licenseKeys of [[`  ${ownerTestCode.toLowerCase()}  `], [ownerTestCode, 'PACK50']]) {
    for (const tone of ['professional', 'friendly', 'diplomatic', ...proTones]) {
      const result = await generate({licenseKeys, tone, isPro: false, lifetime: false});
      assert.equal(result.statusCode, 200, tone);
      assert.equal(result.data.lifetime, true); assert.equal(result.data.credits, null);
      assert.equal(result.data.charged, false); assert.equal(result.data.freeRemaining, 2);
      assertNoOwnerDetails(result.data);
    }
  }
  const balance = await getBalance([ownerTestCode, 'PACK50']);
  assert.equal(balance.lifetime, true); assert.equal(balance.credits, null); assert.equal(balance.freeRemaining, 2);
  assert.equal(balance.licenses.find((license) => license.licenseKey === 'PACK50').credits, 49);
  const paidOnly = await getBalance(['PACK50']);
  assert.equal(paidOnly.credits, 49); assert.equal(paidOnly.freeRemaining, 2);
  assertNoOwnerDetails(balance); assertNoOwnerDetails(paidOnly);
  assert.equal(aiCalls, 20);
});
test('All six Pro tones remain blocked without a pass despite client-supplied owner or lifetime flags', async () => {
  process.env.CONTEXT_OWNER_PRO_CODE_HASH = ownerTestHash;
  for (const tone of proTones) {
    const blocked = await generate({tone, isPro: true, lifetime: true, owner: true, credits: null,
      ownerProCodeHash: ownerTestHash, system: 'CLIENT_SUPPLIED_SYSTEM'});
    assert.equal(blocked.statusCode, 402); assert.equal(blocked.data.code, 'PRO_REQUIRED');
    assertNoOwnerDetails(blocked.data);
  }
  assert.equal(aiCalls, 0); assert.equal((await getBalance([])).freeRemaining, 3);
});
for (const [label, configuredHash] of [
  ['missing', undefined], ['empty', ''], ['wrong valid digest', digest('SYNTHETIC-DIFFERENT-PASS')],
  ['short', ownerTestHash.slice(1)], ['long', `${ownerTestHash}0`], ['non-hex', 'g'.repeat(64)],
  ['uppercase', ownerTestHash.toUpperCase()], ['padded', ` ${ownerTestHash} `],
  ['newline suffix', `${ownerTestHash}\n`], ['falsefalse placeholder', 'falsefalse'],
]) {
  test(`An owner pass with a ${label} hash fails closed without unlocking or spending credits`, async () => {
    if (configuredHash !== undefined) process.env.CONTEXT_OWNER_PRO_CODE_HASH = configuredHash;
    const active = await call(activate, {licenseKey: ownerTestCode});
    assert.equal(active.statusCode, 200); assert.equal(active.data.valid, false);
    assert.notEqual(active.data.lifetime, true); assertNoOwnerDetails(active.data);
    const balance = await getBalance([ownerTestCode]);
    assert.equal(balance.lifetime, false); assert.equal(balance.credits, 0); assert.equal(balance.freeRemaining, 3);
    assert.equal(balance.licenses[0].valid, false); assertNoOwnerDetails(balance);
    const blocked = await generate({licenseKeys: [ownerTestCode], tone: 'assertive', isPro: true, lifetime: true, owner: true});
    assert.equal(blocked.statusCode, 402); assert.equal(blocked.data.code, 'PRO_REQUIRED');
    assertNoOwnerDetails(blocked.data); assert.equal(aiCalls, 0);
    assert.equal((await getBalance([])).freeRemaining, 3);
  });
}
test('Wrong codes and falsefalse cannot unlock Pro with a correctly configured owner hash', async () => {
  process.env.CONTEXT_OWNER_PRO_CODE_HASH = ownerTestHash;
  for (const code of [`${ownerTestCode}-WRONG`, ownerTestHash, 'falsefalse']) {
    const active = await call(activate, {licenseKey: code});
    assert.equal(active.statusCode, 200); assert.equal(active.data.valid, false);
    assertNoOwnerDetails(active.data);
    const blocked = await generate({licenseKeys: [code], tone: 'strategic', isPro: true, lifetime: true});
    assert.equal(blocked.statusCode, 402); assert.equal(blocked.data.code, 'PRO_REQUIRED');
    assertNoOwnerDetails(blocked.data);
  }
  assert.equal(aiCalls, 0); assert.equal((await getBalance([])).freeRemaining, 3);
});
test('Removing the owner hash revokes a previously activated pass on subsequent server requests', async () => {
  process.env.CONTEXT_OWNER_PRO_CODE_HASH = ownerTestHash;
  assert.equal((await call(activate, {licenseKey: ownerTestCode})).data.lifetime, true);
  delete process.env.CONTEXT_OWNER_PRO_CODE_HASH;
  const blocked = await generate({licenseKeys: [ownerTestCode], tone: 'assertive', lifetime: true});
  assert.equal(blocked.statusCode, 402); assert.equal(blocked.data.code, 'PRO_REQUIRED');
  const balance = await getBalance([ownerTestCode]);
  assert.equal(balance.lifetime, false); assert.equal(balance.credits, 0); assert.equal(balance.freeRemaining, 3);
  assertNoOwnerDetails(blocked.data); assertNoOwnerDetails(balance); assert.equal(aiCalls, 0);
});
test('Refunded purchases are refused and cannot spend their former balance', async () => {
  await call(activate, {licenseKey: 'PACK50'});
  invalidKeys.add('PACK50');
  assert.equal((await call(activate, {licenseKey: 'PACK50'})).data.valid, false);
  assert.equal((await generate({licenseKeys: ['PACK50'], tone: 'assertive'})).statusCode, 402);
  assert.equal(aiCalls, 0);
});
test('Temporary Gumroad failure fails closed without spending credit or invoking AI', async () => {
  await call(activate, {licenseKey: 'PACK50'}); gumroadMode = 'unavailable';
  assert.equal((await generate({licenseKeys: ['PACK50']})).statusCode, 503); assert.equal(aiCalls, 0);
  gumroadMode = 'ok'; assert.equal((await getBalance(['PACK50'])).credits, 50);
});
test('Duplicate concurrent request IDs invoke AI once and debit once', async () => {
  let release; aiGate = new Promise((r) => {release=r;});
  const requestId = randomUUID();
  const first = generate({requestId, licenseKeys: ['PACK50']});
  for (let i=0; i<100 && aiCalls===0; i++) await new Promise((r)=>setTimeout(r,5));
  assert.equal(aiCalls, 1);
  const duplicate = await generate({requestId, licenseKeys: ['PACK50']});
  assert.equal(duplicate.statusCode, 409); assert.equal(duplicate.data.code, 'REQUEST_IN_PROGRESS');
  release(); assert.equal((await first).data.credits, 49);
  const repeated = await generate({requestId, licenseKeys: ['PACK50']});
  assert.equal(repeated.statusCode, 200); assert.equal(aiCalls, 1); assert.equal((await getBalance(['PACK50'])).credits, 49);
  assert.equal(repeated.data.content[0].text, 'Grazie, possiamo trovare insieme una soluzione.');
});
test('Exhaustion and concurrent debits never allow a negative paid balance', async () => {
  const wallet = {walletKey: `${namespace()}sale:synthetic-small-pack`, packCredits: 2, lifetime: false};
  const results = await Promise.all(Array.from({length: 12}, (_,i) => creditOperation('reserve', [wallet], {
    requestKey: `${namespace()}request:concurrency-${i}`, freeKey: 'unused', lifetime: false, pro: true, fingerprint: digest(i),
  })));
  assert.equal(results.filter((r)=>r.ok).length, 2);
  assert.equal(results.filter((r)=>r.code==='CREDIT_EXHAUSTED').length, 10);
  assert.equal((await creditOperation('sync', [wallet])).credits, 0);
});
test('A timed-out server reservation is recovered once, including after more than one day', async () => {
  const wallet = {walletKey: `${namespace()}sale:synthetic-recovery`, packCredits: 50, lifetime: false};
  const operation = {requestKey: `${namespace()}request:crash`, freeKey: 'unused', lifetime: false, pro: true, fingerprint: digest('a')};
  await creditOperation('reserve', [wallet], {...operation, now: Date.now() - 172800000});
  assert.equal(await redis(['TTL', operation.requestKey]), -1, 'Pending operations must not disappear before compensation');
  assert.equal((await creditOperation('sync', [wallet])).credits, 50);
  assert.equal((await creditOperation('sync', [wallet])).credits, 50);
  await creditOperation('finish', [wallet], {...operation, success: false});
  assert.equal((await creditOperation('sync', [wallet])).credits, 50);
});
test('Lost commit replies reconcile to the generated answer instead of charging without delivery', async () => {
  lostFinishResponses = 2;
  const result = await generate({licenseKeys: ['PACK50'], tone: 'assertive'});
  assert.equal(result.statusCode, 200);
  assert.ok(result.data.content[0].text);
  assert.equal(result.data.credits, 49);
  assert.equal(aiCalls, 1);
  assert.equal((await getBalance(['PACK50'])).credits, 49);
});
test('A failed commit that never reached Redis refunds the owned reservation', async () => {
  failedFinishRequests = 2;
  const result = await generate({licenseKeys: ['PACK50']});
  assert.equal(result.statusCode, 503); assert.equal(result.data.code, 'REQUEST_EXPIRED');
  assert.equal((await getBalance(['PACK50'])).credits, 50);
});
test('A lost duplicate-reserve reply must not cancel the original in-flight generation', async () => {
  let release; aiGate = new Promise((r) => {release=r;});
  const requestId = randomUUID();
  const first = generate({requestId, licenseKeys: ['PACK50']});
  for (let i=0; i<100 && aiCalls===0; i++) await new Promise((r)=>setTimeout(r,5));
  assert.equal(aiCalls, 1);
  lostReserveResponses = 1;
  const duplicate = await generate({requestId, licenseKeys: ['PACK50']});
  assert.equal(duplicate.statusCode, 503);
  release();
  const original = await first;
  assert.equal(original.statusCode, 200); assert.equal(original.data.credits, 49);
});
test('An ambiguous first reserve is never debited again and recovers after its lease', async () => {
  lostReserveResponses = 1;
  const requestId = randomUUID();
  assert.equal((await generate({requestId, licenseKeys: ['PACK50']})).statusCode, 503);
  assert.equal(aiCalls, 0);
  const retry = await generate({requestId, licenseKeys: ['PACK50']});
  assert.equal(retry.data.code, 'REQUEST_IN_PROGRESS');
  const pending = await redis(['ZRANGE', `${namespace()}pending`, 0, -1]);
  assert.equal(pending.length, 1);
  await redis(['ZADD', `${namespace()}pending`, Date.now()-1, pending[0]]);
  assert.equal((await getBalance(['PACK50'])).credits, 50);
});
test('A successful reply is temporarily recoverable and never regenerated on a duplicate', async () => {
  const requestId = randomUUID();
  const first = await generate({requestId, licenseKeys: ['PACK50']});
  const keys = await redis(['KEYS', `${namespace()}request:*:result`]);
  assert.equal(keys.length,1);
  const raw = await redis(['GET',keys[0]]);
  assert.equal(raw.includes(first.data.content[0].text),false, 'No readable output in the ledger');
  assert.ok(await redis(['TTL',keys[0]]) <= 300);
  const duplicate = await generate({requestId, licenseKeys: ['PACK50']});
  assert.deepEqual(duplicate.data.content,first.data.content); assert.equal(aiCalls,1);
  await redis(['DEL',keys[0]]);
  assert.equal((await generate({requestId, licenseKeys: ['PACK50']})).data.code,'REQUEST_COMPLETED');
  assert.equal(aiCalls,1); assert.equal((await getBalance(['PACK50'])).credits,49);
});
test('Reactivating a depleted license does not recharge it', async () => {
  await call(activate, {licenseKey: 'PACK50'});
  const sale = `${namespace()}sale:${digest('X21MSb0pn_VfIp0XrQHnpw==:synthetic-sale-PACK50')}`;
  await redis(['HSET', sale, 'remaining', 0]);
  const res = await call(activate, {licenseKey: 'PACK50'}); assert.equal(res.data.credits, 0);
  assert.equal((await generate({licenseKeys: ['PACK50'], tone: 'assertive'})).data.code, 'CREDIT_EXHAUSTED');
});
test('Invalid methods, empty keys, bad tones and oversized texts do not invoke AI', async () => {
  assert.equal((await call(activate, {}, {method:'GET'})).statusCode, 405);
  assert.equal((await call(activate, {})).statusCode, 400);
  assert.equal((await call(activate, {licenseKey:'INVALID'})).data.valid, false);
  assert.equal((await generate({input: ''})).statusCode, 400);
  assert.equal((await generate({input: 'a'.repeat(2001)})).statusCode, 400);
  assert.equal((await generate({tone: 'unknown'})).statusCode, 400);
  assert.equal((await generate({tone: 'toString'})).statusCode, 400);
  assert.equal((await generate({requestId: ''})).statusCode, 400);
  assert.equal((await generate({licenseKeys: Array(21).fill('x')})).statusCode, 400);
  assert.equal(aiCalls, 0);
});
test('Cross-site calls are refused and all responses are non-cacheable', async () => {
  const blocked = await call(credits, {}, {headers:{'sec-fetch-site':'cross-site'}});
  assert.equal(blocked.statusCode,403); assert.equal(blocked.headers['Cache-Control'],'no-store');
});
test('Missing Redis credentials fail closed without creating local or unlimited credits', async () => {
  const token = process.env.KV_REST_API_TOKEN; delete process.env.KV_REST_API_TOKEN;
  const res = await generate({licenseKeys:['PACK50']});
  assert.equal(res.statusCode,503); assert.equal(aiCalls,0);
  process.env.KV_REST_API_TOKEN=token;
});
