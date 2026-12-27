import { createHash, createHmac, createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export class ServiceError extends Error {
  constructor(message, status = 503, code = 'SERVICE_UNAVAILABLE') {
    super(message); this.status = status; this.code = code;
  }
}

export const digest = (value) => createHash('sha256').update(String(value)).digest('hex');
export const namespace = () => `context:credits:v1:${process.env.VERCEL_ENV === 'production' ? 'production' : 'preview'}:`;

// Only this server module sees Redis credentials. Never import it from the client.
export async function redisCommand(command) {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new ServiceError('Registro crediti temporaneamente non disponibile. Riprova tra poco.');
  try {
    const response = await fetch(url, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(command), signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new Error('Redis unavailable');
    const data = await response.json();
    if (data.error) throw new Error('Redis command failed');
    return data.result;
  } catch {
    throw new ServiceError('Registro crediti temporaneamente non disponibile. Riprova tra poco.');
  }
}

// All grant/debit/refund operations run atomically on Redis's primary.
// Pending operations never expire before recovery. Original prompts are never stored.
// Successful outputs are cached encrypted for five minutes to recover interrupted replies.
export const CREDIT_SCRIPT = `
local p = cjson.decode(ARGV[1])
local pending = KEYS[1]
local expired = redis.call('ZRANGEBYSCORE', pending, '-inf', p.now, 'LIMIT', 0, 100)
for _, req in ipairs(expired) do
  if redis.call('HGET', req, 'state') == 'pending' then
    local wallet = redis.call('HGET', req, 'wallet')
    if wallet and wallet ~= '' and redis.call('EXISTS', wallet) == 1 then
      redis.call('HINCRBY', wallet, 'remaining', 1)
    end
    redis.call('HSET', req, 'state', 'failed')
    redis.call('EXPIRE', req, 86400)
  end
  redis.call('ZREM', pending, req)
end
for _, w in ipairs(p.wallets or {}) do
  if redis.call('HEXISTS', w.key, 'total') == 0 then
    redis.call('HSET', w.key, 'total', w.total, 'remaining', w.total)
  end
end
local function snapshot()
  local balances = {}
  local total = 0
  for _, w in ipairs(p.wallets or {}) do
    local left = tonumber(redis.call('HGET', w.key, 'remaining') or '0')
    total = total + left
    table.insert(balances, left)
  end
  local free = 3
  if p.freeKey and p.freeKey ~= '' then
    free = tonumber(redis.call('HGET', p.freeKey, 'remaining') or '3')
  end
  return {credits=total, balances=balances, freeRemaining=free}
end
if p.op == 'sync' then return cjson.encode(snapshot()) end
if p.op == 'reserve' then
  local state = redis.call('HGET', p.requestKey, 'state')
  if state then
    local code = 'REQUEST_COMPLETED'
    if state == 'pending' then code = 'REQUEST_IN_PROGRESS' end
    if redis.call('HGET', p.requestKey, 'fingerprint') ~= p.fingerprint then
      code = 'REQUEST_MISMATCH'
    elseif state == 'done' then
      local cached = redis.call('GET', p.requestKey .. ':result')
      if cached then
        local result = snapshot()
        result.ok = true
        result.replay = true
        result.cachedResult = cached
        result.charged = redis.call('HGET', p.requestKey, 'charged') == '1'
        return cjson.encode(result)
      end
    end
    return cjson.encode({ok=false, code=code})
  end
  local chosen = ''
  if not p.lifetime then
    for _, w in ipairs(p.wallets or {}) do
      if tonumber(redis.call('HGET', w.key, 'remaining') or '0') > 0 then chosen=w.key; break end
    end
    if chosen == '' then
      if p.pro then return cjson.encode({ok=false, code=(#p.wallets > 0 and 'CREDIT_EXHAUSTED' or 'PRO_REQUIRED')}) end
      chosen = p.freeKey
      if redis.call('HEXISTS', chosen, 'remaining') == 0 then
        redis.call('HSET', chosen, 'remaining', 3)
        redis.call('EXPIRE', chosen, 172800)
      end
      if tonumber(redis.call('HGET', chosen, 'remaining') or '0') <= 0 then
        return cjson.encode({ok=false, code='FREE_LIMIT'})
      end
    end
    redis.call('HINCRBY', chosen, 'remaining', -1)
  end
  redis.call('HSET', p.requestKey, 'state', 'pending', 'wallet', chosen, 'fingerprint', p.fingerprint)
  redis.call('HSET', p.requestKey, 'charged', (chosen ~= '' and chosen ~= p.freeKey) and '1' or '0')
  redis.call('ZADD', pending, p.now + 120000, p.requestKey)
  local result = snapshot()
  result.ok = true
  result.charged = chosen ~= '' and chosen ~= p.freeKey
  return cjson.encode(result)
end
if p.op == 'finish' then
  local state = redis.call('HGET', p.requestKey, 'state')
  if state == 'pending' then
    if not p.success then
      local wallet = redis.call('HGET', p.requestKey, 'wallet')
      if wallet and wallet ~= '' and redis.call('EXISTS', wallet) == 1 then
        redis.call('HINCRBY', wallet, 'remaining', 1)
      end
    end
    state = p.success and 'done' or 'failed'
    if p.success and p.resultEnvelope then
      redis.call('SET', p.requestKey .. ':result', p.resultEnvelope, 'EX', 300)
    end
    redis.call('HSET', p.requestKey, 'state', state)
    redis.call('EXPIRE', p.requestKey, 86400)
    redis.call('ZREM', pending, p.requestKey)
  end
  local result = snapshot()
  result.state = state or 'missing'
  return cjson.encode(result)
end
return cjson.encode({ok=false, code='INVALID_OPERATION'})
`;

export function anonymousWallet(req, date = new Date()) {
  // Trust only Vercel's overwritten client-IP header, not user-supplied forwarded headers.
  const ip = String(req.headers?.['x-vercel-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();
  const day = date.toISOString().slice(0, 10);
  const secret = process.env.CONTEXT_CREDIT_SECRET || process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!secret) throw new ServiceError('Registro crediti temporaneamente non disponibile.');
  const id = createHmac('sha256', secret).update(`daily-free:${day}:${ip}`).digest('hex');
  return `${namespace()}free:${id}`;
}

export function requestKey(licenses, freeKey, requestId) {
  const owner = licenses.length ? licenses.map((l) => l.walletKey || digest(l.licenseKey)).sort().join('|') : freeKey;
  return `${namespace()}request:${digest(`${owner}:${requestId}`)}`;
}

export async function creditOperation(op, licenses = [], extra = {}) {
  const wallets = [...new Map(licenses.filter((l) => !l.lifetime).map((l) => [l.walletKey, {key: l.walletKey, total: l.packCredits}])).values()];
  const raw = await redisCommand(['EVAL', CREDIT_SCRIPT, 1, `${namespace()}pending`, JSON.stringify({op, now: Date.now(), wallets, ...extra})]);
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
}

export async function finishOperation(licenses, extra) {
  // Safe to retry: the atomic script transitions pending -> done/failed only once.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try { return await creditOperation('finish', licenses, extra); }
    catch (error) { if (attempt === 1) throw error; }
  }
}

function resultCacheKey() {
  const secret = process.env.CONTEXT_CREDIT_SECRET || process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!secret) throw new ServiceError('Servizio temporaneamente non disponibile.');
  return createHmac('sha256', secret).update('context-result-cache-v1').digest();
}

export function encryptResult(text) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', resultCacheKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), ciphertext].map((b) => b.toString('base64url')).join('.');
}

export function decryptResult(envelope) {
  try {
    const [iv, tag, ciphertext] = String(envelope).split('.').map((part) => Buffer.from(part, 'base64url'));
    const decipher = createDecipheriv('aes-256-gcm', resultCacheKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    throw new ServiceError('La risposta precedente non è più recuperabile. Nessun nuovo credito è stato addebitato.', 409, 'REQUEST_COMPLETED');
  }
}

export async function throttle(req) {
  const key = `${anonymousWallet(req)}:rate`;
  const script = `local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],60) end; return n`;
  const count = await redisCommand(['EVAL', script, 1, key]);
  if (Number(count) > 90) throw new ServiceError('Troppe richieste. Attendi un minuto e riprova.', 429, 'RATE_LIMIT');
}
