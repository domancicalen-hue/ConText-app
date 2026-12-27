import { ServiceError } from './credit-store.js';

export function prepare(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    res.status(405).json({error: 'Metodo non consentito', code: 'METHOD_NOT_ALLOWED'});
    return false;
  }
  const contentType = String(req.headers?.['content-type'] || '');
  if (!contentType.toLowerCase().startsWith('application/json')) {
    res.status(415).json({error: 'Invia una richiesta JSON.', code: 'INVALID_CONTENT_TYPE'});
    return false;
  }
  const site = req.headers?.['sec-fetch-site'];
  if (site === 'cross-site') {
    res.status(403).json({error: 'Richiesta non consentita.', code: 'CROSS_SITE_REQUEST'});
    return false;
  }
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    res.status(400).json({error: 'Richiesta non valida.', code: 'INVALID_REQUEST'});
    return false;
  }
  return true;
}

export function sendError(res, error) {
  const known = error instanceof ServiceError;
  return res.status(known ? error.status : 503).json({
    error: known ? error.message : 'Servizio temporaneamente non disponibile. Riprova tra poco.',
    code: known ? error.code : 'SERVICE_UNAVAILABLE',
  });
}
