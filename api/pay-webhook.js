// POST /api/pay/webhook  — à brancher quand le compte agrégateur est ouvert.
// L'agrégateur (CinetPay, DPO, PayDunya...) appellera cette URL après le
// paiement du client. Vérifier alors la signature/clé secrète, puis marquer
// la commande payée (D1) et libérer le service automatiquement.
module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  if (req.method !== 'POST') { res.status(405).json({ ok:false, error:'method' }); return; }
  const secret = process.env.PAY_AGGREGATOR_SECRET || '';
  const got = (req.headers && (req.headers['x-pay-signature'] || req.headers['x-signature'] || '')) || '';
  if (!secret || got !== secret) { res.status(401).json({ ok:false, error:'bad_signature' }); return; }
  let body = req.body || {};
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch(e){ body = {}; } }
  const ref = String(body.ref || body.transaction_id || body.id || '');
  const paid = body.status === 'paid' || body.status === 'success' || body.paid === true;
  // TODO: UPDATE orders SET status='paid' WHERE ref=?  (D1) + libérer le service.
  res.status(200).json({ ok:true, ref, paid, received:true });
};
