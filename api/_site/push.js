const { json, supabase, timingSafeEqualText } = require('../_lib');
const { sendPush, vapidKeys, validEndpoint } = require('./webpush');

const MAX_PER_USER = 5;
const testHits = new Map();

function kenyaToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Nairobi', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
function money(n, c) {
  try { return new Intl.NumberFormat('en-KE', { style: 'currency', currency: c || 'KES', maximumFractionDigits: 0 }).format(n); }
  catch (e) { return (c || '') + ' ' + Math.round(n); }
}

// Who is calling? Checks the person's own sign-in token with Supabase. Returns the user id or null.
async function userFromRequest(req) {
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token || token.length < 20) return null;
  try {
    const r = await fetch(process.env.SUPABASE_URL.replace(/\/$/, '') + '/auth/v1/user', { headers: { apikey: process.env.SUPABASE_SERVICE_ROLE_KEY, Authorization: 'Bearer ' + token } });
    if (!r.ok) return null;
    const u = await r.json();
    return u && /^[0-9a-f-]{36}$/i.test(u.id || '') ? u.id : null;
  } catch (e) { return null; }
}

function sameSite(req) {
  const origin = String(req.headers.origin || '');
  if (!origin) return true;
  try { return new URL(origin).host === req.headers.host; } catch (e) { return false; }
}

// GET /api/ping?push=key  -> the public key the browser needs (not a secret)
function publicKey(req, res) {
  const k = vapidKeys();
  res.setHeader('Cache-Control', 'public, max-age=300');
  return res.status(200).setHeader('Content-Type', 'application/json; charset=utf-8').end(JSON.stringify({ key: k ? k.pub : null }));
}

// POST { push: 'subscribe' | 'unsubscribe' | 'test', ... } with the signed-in user's token
async function manage(req, res) {
  if (!sameSite(req)) return json(res, 403, { error: 'Not allowed' });
  if (!vapidKeys()) return json(res, 503, { error: 'Reminders are not set up yet.' });
  const uid = await userFromRequest(req);
  if (!uid) return json(res, 401, { error: 'Please sign in again.' });
  const b = req.body || {};
  try {
    if (b.push === 'subscribe') {
      const s = b.subscription || {};
      const endpoint = String(s.endpoint || ''), p256dh = String(s.keys && s.keys.p256dh || ''), auth = String(s.keys && s.keys.auth || '');
      if (!validEndpoint(endpoint) || endpoint.length > 600 || p256dh.length < 20 || p256dh.length > 200 || auth.length < 8 || auth.length > 100) return json(res, 400, { error: 'That phone could not be registered.' });
      const mine = await supabase('push_subscriptions?select=id,endpoint&user_id=eq.' + uid + '&order=created_at.asc&limit=20', { method: 'GET' }) || [];
      const others = mine.filter((x) => x.endpoint !== endpoint);
      for (const old of others.slice(0, Math.max(0, others.length - (MAX_PER_USER - 1)))) {
        await supabase('push_subscriptions?id=eq.' + old.id, { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
      }
      await supabase('push_subscriptions?on_conflict=endpoint', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify({ user_id: uid, endpoint, p256dh, auth, last_sent_on: null }) });
      return json(res, 200, { ok: true });
    }
    if (b.push === 'unsubscribe') {
      const endpoint = String(b.endpoint || '');
      if (endpoint.length < 20 || endpoint.length > 600) return json(res, 400, { error: 'Invalid request.' });
      await supabase('push_subscriptions?user_id=eq.' + uid + '&endpoint=eq.' + encodeURIComponent(endpoint), { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
      return json(res, 200, { ok: true });
    }
    if (b.push === 'test') {
      const last = testHits.get(uid) || 0;
      if (Date.now() - last < 30000) return json(res, 429, { error: 'Please wait a few seconds before sending another test.' });
      testHits.set(uid, Date.now()); if (testHits.size > 2000) testHits.clear();
      const subs = await supabase('push_subscriptions?select=id,endpoint,p256dh,auth&user_id=eq.' + uid + '&limit=' + MAX_PER_USER, { method: 'GET' }) || [];
      if (!subs.length) return json(res, 404, { error: 'Turn reminders on first.' });
      let sent = 0;
      for (const sub of subs) {
        const r = await sendPush(sub, { title: 'BizKipe reminders are on', body: 'You will get a message like this when an invoice is overdue.', url: '/dashboard', tag: 'bizkipe-test' });
        if (r.ok) sent++;
        if (r.gone) await supabase('push_subscriptions?id=eq.' + sub.id, { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
      }
      return json(res, sent ? 200 : 502, sent ? { ok: true, sent } : { error: 'The test could not be delivered. Turn reminders off and on again.' });
    }
    return json(res, 400, { error: 'Unsupported request.' });
  } catch (error) {
    console.error('push error:', error.message);
    return json(res, 503, { error: 'Reminders are not available right now. Please try again later.', setup_needed: /relation|does not exist|push_subscriptions/i.test(error.message) });
  }
}

// Daily job (Vercel Cron). One message per person per day, only if an invoice is overdue.
async function cron(req, res) {
  const secret = process.env.CRON_SECRET;
  const supplied = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!secret || !timingSafeEqualText(supplied, secret)) return json(res, 401, { error: 'Unauthorized' });
  if (!vapidKeys()) return json(res, 503, { error: 'Reminders are not set up yet.' });
  const started = Date.now(), today = kenyaToday();
  const out = { users: 0, notified: 0, skipped: 0, removed: 0, failed: 0 };
  try {
    const subs = await supabase('push_subscriptions?select=id,user_id,endpoint,p256dh,auth,last_sent_on&or=(last_sent_on.is.null,last_sent_on.lt.' + today + ')&order=user_id.asc&limit=400', { method: 'GET' }) || [];
    const byUser = new Map();
    for (const s of subs) { if (!byUser.has(s.user_id)) byUser.set(s.user_id, []); byUser.get(s.user_id).push(s); }
    for (const [uid, list] of byUser) {
      if (Date.now() - started > 8000) break;               // stay inside the function time limit; the rest go tomorrow
      out.users++;
      const docs = await supabase('saved_documents?select=id,total,currency&user_id=eq.' + uid + '&doc_type=eq.invoice&due_date=lt.' + today + '&status=neq.paid&status=neq.declined&limit=300', { method: 'GET' }) || [];
      let overdue = [];
      if (docs.length) {
        const ids = docs.map((d) => d.id);
        const pays = await supabase('document_payments?select=saved_document_id,amount&saved_document_id=in.(' + ids.join(',') + ')&limit=3000', { method: 'GET' }) || [];
        const paid = {};
        for (const p of pays) paid[p.saved_document_id] = (paid[p.saved_document_id] || 0) + (Number(p.amount) || 0);
        overdue = docs.map((d) => ({ cur: d.currency || 'KES', bal: (Number(d.total) || 0) - (paid[d.id] || 0) })).filter((d) => d.bal > 0.009);
      }
      if (!overdue.length) { out.skipped++; continue; }
      const totals = {};
      for (const d of overdue) totals[d.cur] = (totals[d.cur] || 0) + d.bal;
      const amount = Object.entries(totals).map(([c, v]) => money(v, c)).join(' + ');
      const n = overdue.length;
      const payload = { title: n === 1 ? '1 invoice is overdue' : n + ' invoices are overdue', body: amount + ' is still unpaid. Tap to follow up with your customers.', url: '/dashboard', tag: 'bizkipe-overdue' };
      let any = false;
      for (const sub of list) {
        const r = await sendPush(sub, payload);
        if (r.ok) { any = true; await supabase('push_subscriptions?id=eq.' + sub.id, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ last_sent_on: today }) }); }
        else if (r.gone) { out.removed++; await supabase('push_subscriptions?id=eq.' + sub.id, { method: 'DELETE', headers: { Prefer: 'return=minimal' } }); }
        else out.failed++;
      }
      if (any) out.notified++;
    }
    return json(res, 200, { ok: true, ...out });
  } catch (error) {
    console.error('push cron error:', error.message);
    return json(res, 503, { error: 'Reminder job failed.' });
  }
}

module.exports = { publicKey, manage, cron };
