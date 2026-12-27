import { prepare, sendError } from '../lib/http.js';
import { throttle, anonymousWallet } from '../lib/credit-store.js';
import { licenseKeysFrom, verifyLicenses, licenseBalances } from '../lib/licenses.js';

export default async function handler(req, res) {
  if (!prepare(req, res)) return;
  try {
    const keys = licenseKeysFrom(req.body);
    await throttle(req);
    const licenses = await verifyLicenses(keys);
    return res.status(200).json(await licenseBalances(licenses, anonymousWallet(req)));
  } catch (error) { return sendError(res, error); }
}
