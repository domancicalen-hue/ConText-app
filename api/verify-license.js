import { prepare, sendError } from '../lib/http.js';
import { throttle, anonymousWallet, ServiceError } from '../lib/credit-store.js';
import { verifyLicense, licenseBalances } from '../lib/licenses.js';

export default async function handler(req, res) {
  if (!prepare(req, res)) return;
  try {
    const key = req.body.licenseKey;
    if (typeof key !== 'string' || !key.trim() || key.length > 160) {
      throw new ServiceError('Inserisci il codice licenza ricevuto dopo l’acquisto.', 400, 'INVALID_LICENSE');
    }
    await throttle(req);
    const license = await verifyLicense(key);
    if (!license.valid) return res.status(200).json(license);
    const balance = await licenseBalances([license], anonymousWallet(req));
    return res.status(200).json(balance.licenses[0]);
  } catch (error) { return sendError(res, error); }
}
