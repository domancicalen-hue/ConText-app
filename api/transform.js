import { prepare, sendError } from '../lib/http.js';
import { ServiceError, digest, throttle, anonymousWallet, creditOperation, requestKey, finishOperation, encryptResult, decryptResult } from '../lib/credit-store.js';
import { licenseKeysFrom, verifyLicenses } from '../lib/licenses.js';

const TONES = Object.freeze({
  professional: {pro: false, prompt: 'professionale: formale, preciso, rispettoso. Niente colloquialismi.'},
  friendly: {pro: false, prompt: 'amichevole: caldo, naturale, come un collega fidato.'},
  diplomatic: {pro: false, prompt: 'diplomatico: neutro, equilibrato, lascia porte aperte.'},
  assertive: {pro: true, prompt: 'assertivo: diretto, fermo, nessuna scusa. Frasi brevi.'},
  empathetic: {pro: true, prompt: 'empatico: riconosce prima il punto di vista altrui, poi il proprio.'},
  socratic: {pro: true, prompt: 'socratico: usa domande intelligenti invece di affermazioni.'},
  stoic: {pro: true, prompt: 'stoico: minimalista, freddo, solo fatti essenziali.'},
  strategic: {pro: true, prompt: 'strategico: ogni frase calibrata per ottenere un effetto preciso.'},
  ironic: {pro: true, prompt: 'ironico elegante: sottile, mai volgare. Intelligente e distante.'},
});
const SCENARIOS = Object.freeze({review: 'Rispondere a una critica', raise: 'Chiedere quello che meriti',
  late: 'Scusarsi con classe', refuse: 'Rifiutare con eleganza', feedback: 'Dire una cosa scomoda', followup: 'Se nessuno risponde...'});
const REQUEST_ERRORS = {
  CREDIT_EXHAUSTED: 'Hai esaurito i crediti. Attiva un nuovo pacchetto per continuare con i toni avanzati.',
  PRO_REQUIRED: 'Per questo tono serve un pacchetto crediti attivo.',
  FREE_LIMIT: 'Hai esaurito le tre prove gratuite di oggi. Attiva un pacchetto per continuare.',
  REQUEST_IN_PROGRESS: 'Questa richiesta è già in elaborazione. Attendi il risultato.',
  REQUEST_COMPLETED: 'Questa richiesta è già stata gestita e non verrà addebitata di nuovo. Puoi avviarne una nuova.',
  REQUEST_MISMATCH: 'Identificativo richiesta già usato. Avvia una nuova riscrittura.',
};

export default async function handler(req, res) {
  if (!prepare(req, res)) return;
  let reservation;
  let licenses = [];
  let finished = false;
  let generatedText;
  let debit;
  let lifetime = false;
  const respond = (text, ledger) => res.status(200).json({content: [{type: 'text', text}],
    credits: lifetime ? null : ledger.credits, lifetime, freeRemaining: ledger.freeRemaining, charged: debit.charged});
  try {
    const {input, tone: toneId, scenario, requestId} = req.body;
    const tone = typeof toneId === 'string' && Object.hasOwn(TONES, toneId) ? TONES[toneId] : null;
    if (typeof input !== 'string' || !input.trim() || input.length > 2000 || !tone ||
        typeof requestId !== 'string' || !/^[a-zA-Z0-9_-]{16,80}$/.test(requestId) ||
        (scenario != null && !Object.hasOwn(SCENARIOS, scenario))) {
      throw new ServiceError('Richiesta non valida. Inserisci un testo di massimo 2000 caratteri e scegli un tono.', 400, 'INVALID_REQUEST');
    }
    const keys = licenseKeysFrom(req.body);
    if (!process.env.ANTHROPIC_API_KEY) throw new ServiceError('Servizio di riscrittura non disponibile. Riprova più tardi.');
    await throttle(req);
    licenses = (await verifyLicenses(keys)).filter((l) => l.valid);
    lifetime = licenses.some((l) => l.lifetime);
    const freeKey = anonymousWallet(req);
    const operation = {requestKey: requestKey(licenses, freeKey, requestId), freeKey};
    debit = await creditOperation('reserve', licenses, {...operation, lifetime, pro: tone.pro,
      fingerprint: digest(JSON.stringify({input, toneId, scenario: scenario || null}))});
    if (!debit.ok) {
      const status = String(debit.code).startsWith('REQUEST_') ? 409 : 402;
      throw new ServiceError(REQUEST_ERRORS[debit.code] || 'Impossibile avviare la riscrittura.', status, debit.code);
    }
    if (debit.replay) return respond(decryptResult(debit.cachedResult), debit);
    // Only a confirmed owner may roll back. An uncertain reserve must not cancel
    // another invocation's pending request; stale reservations recover after 120s.
    reservation = operation;
    const context = scenario ? ` Contesto: ${SCENARIOS[scenario]}.` : '';
    try {
      const response = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST', headers: {'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY,
          'anthropic-version': '2023-06-01'},
        signal: AbortSignal.timeout(35000),
        body: JSON.stringify({model: 'claude-sonnet-4-6', max_tokens: 600,
          system: `Sei un esperto di comunicazione scritta in italiano.${context} Riscrivi il messaggio nel tono indicato. Rispondi SOLO con il testo riscritto. Niente virgolette, niente spiegazioni. Massimo 4 frasi. Sempre in italiano.`,
          messages: [{role: 'user', content: `Tono: ${tone.prompt}\n\nMessaggio: "${input.trim()}"`}]}),
      });
      if (!response.ok) throw new Error('AI unavailable');
      const data = await response.json();
      generatedText = data.content?.filter((c) => c.type === 'text').map((c) => c.text || '').join('').trim();
      if (!generatedText) throw new Error('Empty AI result');
    } catch {
      throw new ServiceError('La riscrittura non è riuscita. Il credito non viene consumato: riprova.', 502, 'AI_ERROR');
    }
    const ledger = await finishOperation(licenses, {...reservation, success: true, resultEnvelope: encryptResult(generatedText)});
    if (ledger.state !== 'done') throw new ServiceError('La richiesta è scaduta: il credito è stato ripristinato. Riprova.', 503, 'REQUEST_EXPIRED');
    finished = true;
    return respond(generatedText, ledger);
  } catch (error) {
    if (reservation && !finished) {
      try {
        const ledger = await finishOperation(licenses, {...reservation, success: false});
        // A commit may have succeeded even when Redis's response was lost.
        // Keep the already-generated result rather than charging without delivery.
        if (ledger.state === 'done' && generatedText) return respond(generatedText, ledger);
        if (generatedText && ledger.state === 'failed') {
          error = new ServiceError('La richiesta non è stata completata: il credito è stato ripristinato. Riprova.', 503, 'REQUEST_EXPIRED');
        }
      } catch {
        error = new ServiceError('Servizio temporaneamente non disponibile. Riprova per recuperare la risposta senza un secondo addebito; se la richiesta non era completata, un eventuale credito prenotato torna disponibile alla verifica del saldo dopo due minuti.', 503, 'REFUND_PENDING');
      }
    }
    return sendError(res, error);
  }
}
