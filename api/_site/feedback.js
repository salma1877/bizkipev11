const { json, supabase, clientHash } = require('../_lib');

// Best-effort throttle per server instance: 5 messages per address per 10 minutes.
const hits = new Map();
function throttled(ip) {
  const now = Date.now(), e = hits.get(ip);
  if (!e || now - e.start > 600000) { hits.set(ip, { start: now, n: 1 }); return false; }
  e.n += 1;
  if (hits.size > 5000) hits.clear();
  return e.n > 5;
}
const KINDS = new Set(['feedback', 'bug', 'question', 'idea']);

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' });
  const origin = String(req.headers.origin || '');
  if (origin) {
    try { if (new URL(origin).host !== req.headers.host) return json(res, 403, { error: 'Not allowed' }); }
    catch { return json(res, 403, { error: 'Not allowed' }); }
  }
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  // Hidden field that real people leave empty; bots fill it. Pretend success.
  if (String(body.website || '').trim()) return json(res, 200, { ok: true });
  const hash = clientHash(req);
  if (throttled(hash)) return json(res, 429, { error: 'You have sent a few messages already. Please try again in a little while.' });
  const message = String(body.message || '').replace(/\r/g, '').trim();
  if (message.length < 5) return json(res, 400, { error: 'Please write a little more so we can help.' });
  if (message.length > 2000) return json(res, 400, { error: 'Please keep your message under 2000 characters.' });
  const kind = KINDS.has(body.kind) ? body.kind : 'feedback';
  const contact = String(body.contact || '').trim().slice(0, 120);
  let page = String(body.page || '/').split(/[?#]/)[0];
  if (!page.startsWith('/')) page = '/';
  try {
    await supabase('feedback_messages', {
      method: 'POST',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({ kind, message, contact, page: page.slice(0, 80), ip_hash: hash })
    });
    return json(res, 200, { ok: true });
  } catch (error) {
    console.error('feedback error:', error.message);
    return json(res, 503, { error: 'Could not send right now. Please message us on WhatsApp instead.' });
  }
};
