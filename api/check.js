/* Fonction Vercel : GET /api/check?number=<chiffres>
 *
 * Vérification du statut d'un numéro WhatsApp via UNE source externe
 * temps réel, de la même façon que l'application NOX BAN CHECK :
 *
 *   POST <API_BASE>/api/check   corps JSON : { "number": "<chiffres>" }
 *   Réponse JSON                  : { "banned": true|false, "reason"?: "..." }
 *
 * API_BASE par défaut : https://checkban-jet.vercel.app
 * (variable d'environnement CHECK_API_BASE pour changer d'adresse).
 * Aucun nom de fournisseur n'est affiché dans l'application : l'app ne
 * reçoit que le verdict dentsu_cek habituel.
 *
 * Réponse : { ok: true, number, registered: true|false, banned, source }
 *        ou { ok: false, error }
 */

const API_BASE = String(process.env.CHECK_API_BASE || 'https://checkban-jet.vercel.app')
  .trim()
  .replace(/\/+$/, '');
const TIMEOUT_MS = 20000;

async function checkViaApi(number) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(API_BASE + '/api/check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ number }),
      signal: ctl.signal,
    });
    const data = await r.json().catch(() => null);
    if (!r.ok || !data || typeof data.banned !== 'boolean') return null;
    return data.banned;
  } catch (e) {
    return null; // service injoignable ou délai dépassé
  } finally {
    clearTimeout(timer);
  }
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');

  if (req.method === 'OPTIONS') { res.status(204).end(); return; }
  if (req.method !== 'GET') { res.status(405).json({ ok: false, error: 'method' }); return; }

  const raw = req.query && req.query.number ? String(req.query.number) : '';
  const number = raw.replace(/\D/g, '');
  if (number.length < 6 || number.length > 15) {
    res.status(400).json({ ok: false, error: 'invalid_number' });
    return;
  }

  try {
    const banned = await checkViaApi(number);
    if (banned === null) {
      res.status(502).json({ ok: false, error: 'unreadable' });
      return;
    }
    res.status(200).json({
      ok: true,
      number,
      registered: !banned,
      banned,
      source: 'api',
    });
  } catch (e) {
    res.status(502).json({ ok: false, error: 'upstream' });
  }
};
