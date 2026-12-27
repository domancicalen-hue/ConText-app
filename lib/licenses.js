import { timingSafeEqual } from 'node:crypto';
import { ServiceError, digest, namespace, creditOperation } from './credit-store.js';

const PACKS = Object.freeze({dkrlxk: 50, pcpvoe: 200, jiqlsz: 500});
const SELLER_ID = 'X21MSb0pn_VfIp0XrQHnpw==';
const split = (value) => String(value || '').split(',').map((s) => s.trim()).filter(Boolean);
export const normalizeLicense = (key) => String(key || '').trim().toUpperCase();

function matchesOwnerProCode(licenseKey) {
  const expectedHash = process.env.CONTEXT_OWNER_PRO_CODE_HASH;
  if (typeof expectedHash !== 'string' || expectedHash.length !== 64 || !/^[0-9a-f]{64}$/.test(expectedHash)) return false;
  return timingSafeEqual(Buffer.from(digest(licenseKey), 'hex'), Buffer.from(expectedHash, 'hex'));
}

export function licenseKeysFrom(body) {
  const list = body.licenseKeys ?? (body.licenseKey ? [body.licenseKey] : []);
  if (!Array.isArray(list) || list.length > 20 || list.some((k) => typeof k !== 'string' || k.length > 160)) {
    throw new ServiceError('Elenco licenze non valido (massimo 20 codici).', 400, 'INVALID_LICENSES');
  }
  return [...new Set(list.map(normalizeLicense).filter(Boolean))];
}

function identifiers() {
  const ids = [...split(process.env.GUMROAD_PRODUCT_IDS), ...split(process.env.GUMROAD_PRODUCT_ID)];
  const slugs = [...split(process.env.GUMROAD_PRODUCT_PERMALINKS), ...split(process.env.GUMROAD_PRODUCT_PERMALINK)];
  return [...new Set(ids)].map((value) => ({type: 'product_id', value})).concat(
    [...new Set(slugs)].map((value) => ({type: 'product_permalink', value})),
  );
}

export async function verifyLicense(key) {
  const licenseKey = normalizeLicense(key);
  if (!licenseKey || licenseKey.length > 160) return {valid: false, licenseKey, error: 'Codice licenza non valido.'};
  const lifetime = split(process.env.FREE_LIFETIME_CODES).map(normalizeLicense).includes(licenseKey) || matchesOwnerProCode(licenseKey);
  if (lifetime) return {valid: true, licenseKey, lifetime: true, packCredits: null, credits: null,
    purchase: {productName: 'ConText Pro Lifetime', source: 'lifetime-code'}};
  const products = identifiers();
  if (!products.length) throw new ServiceError('Verifica licenza non configurata. Contatta il supporto.');
  let temporarilyUnavailable = false;
  for (const product of products) {
    let data;
    try {
      const form = new URLSearchParams({[product.type]: product.value, license_key: licenseKey, increment_uses_count: 'false'});
      const response = await fetch('https://api.gumroad.com/v2/licenses/verify', {
        method: 'POST', headers: {'Content-Type': 'application/x-www-form-urlencoded'},
        body: form.toString(), signal: AbortSignal.timeout(8000),
      });
      if (response.status === 404 || response.status === 400) continue;
      if (!response.ok) { temporarilyUnavailable = true; continue; }
      data = await response.json();
    } catch { temporarilyUnavailable = true; continue; }
    if (!data.success || !data.purchase) continue;
    const purchase = data.purchase;
    if (purchase.refunded || purchase.chargebacked || (purchase.disputed && !purchase.dispute_won) ||
        purchase.subscription_ended_at || purchase.subscription_failed_at || purchase.subscription_id) {
      return {valid: false, licenseKey, error: 'Pagamento rimborsato, contestato o non valido per questo pacchetto.'};
    }
    if (purchase.seller_id && purchase.seller_id !== SELLER_ID) continue;
    const slug = String(purchase.permalink || '').trim() || String(purchase.product_permalink || '').split('/l/')[1]?.split(/[?#]/)[0];
    const pack = PACKS[slug];
    const quantity = Number(purchase.quantity ?? 1);
    if (!pack || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 1000 || !purchase.sale_id) {
      throw new ServiceError('Pacchetto non riconosciuto. Contatta il supporto: il codice non è stato consumato.');
    }
    // Gumroad's historical uses counter counted activations, not paid generations.
    // Never import that counter: the first corrected activation grants the full purchase once.
    return {valid: true, licenseKey, lifetime: false, packCredits: pack * quantity,
      walletKey: `${namespace()}sale:${digest(`${SELLER_ID}:${purchase.sale_id}`)}`,
      purchase: {productName: purchase.product_name || `ConText ${pack} crediti`, productId: purchase.product_id, source: 'gumroad-license'}};
  }
  if (temporarilyUnavailable) throw new ServiceError('Gumroad non risponde. Riprova tra poco: nessun credito è stato consumato.');
  return {valid: false, licenseKey, error: 'Codice licenza non valido.'};
}

export async function verifyLicenses(keys) {
  // Bound concurrency to avoid flooding Gumroad on portfolios with several purchases.
  const results = new Array(keys.length);
  let index = 0;
  async function worker() {
    while (index < keys.length) { const i = index++; results[i] = await verifyLicense(keys[i]); }
  }
  await Promise.all(Array.from({length: Math.min(3, keys.length)}, worker));
  return results;
}

export function publicLicense(license, credits) {
  const {walletKey, ...safe} = license;
  return {...safe, ...(license.valid ? {credits: license.lifetime ? null : credits} : {})};
}

export async function licenseBalances(licenses, freeKey) {
  const valid = licenses.filter((l) => l.valid);
  const unique = [...new Map(valid.filter((l) => !l.lifetime).map((l) => [l.walletKey, l])).values()];
  const ledger = await creditOperation('sync', unique, {freeKey});
  const balances = new Map(unique.map((l, i) => [l.walletKey, ledger.balances[i]]));
  const lifetime = valid.some((l) => l.lifetime);
  return {valid: true, lifetime, credits: lifetime ? null : ledger.credits, freeRemaining: ledger.freeRemaining,
    licenses: licenses.map((l) => publicLicense(l, balances.get(l.walletKey)))};
}
