const { json, adminGuard, supabase, darajaAccessToken } = require('../_lib');

// Runs on demand from the admin page. Reports only ok / warning / problem and short plain text.
// It never returns keys, tokens or other secret values.
const REQUIRED = [
  ['SUPABASE_URL', 'Database address'],
  ['SUPABASE_SERVICE_ROLE_KEY', 'Database server key'],
  ['ADMIN_TOKEN', 'Admin token'],
  ['DOWNLOAD_SECRET', 'Download link secret']
];
const MPESA = ['DARAJA_CONSUMER_KEY', 'DARAJA_CONSUMER_SECRET', 'DARAJA_SHORTCODE', 'DARAJA_PASSKEY', 'DARAJA_CALLBACK_KEY', 'APP_URL'];
const TABLES = [
  ['orders', 'Orders', 'the original schema'],
  ['site_visitors', 'Visitor counts', 'v6.5'],
  ['admin_activity', 'Admin activity log', 'v6.6'],
  ['site_announcement', 'Announcement banner', 'v6.7'],
  ['feedback_messages', 'Messages inbox', 'v6.7'],
  ['push_subscriptions', 'Phone reminders', 'v6.8'],
  ['bizkipe_payment_claims', 'Payment notices', 'v6.9']
];

function withTimeout(promise, ms) {
  let t;
  return Promise.race([promise, new Promise((_, rej) => { t = setTimeout(() => rej(new Error('Took longer than ' + Math.round(ms / 1000) + ' seconds')), ms); })]).finally(() => clearTimeout(t));
}
async function timed(id, label, fn) {
  const start = Date.now();
  try {
    const r = await withTimeout(fn(), 7000);
    return { id, label, status: r.status, detail: r.detail, ms: Date.now() - start };
  } catch (error) {
    return { id, label, status: 'problem', detail: String(error.message || 'Failed').slice(0, 160), ms: Date.now() - start };
  }
}

module.exports = async function handler(req, res) {
  if (!(await adminGuard(req, res))) return;
  if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' });
  const env = process.env;
  const checks = [];

  const missing = REQUIRED.filter(([k]) => !env[k]).map(([, l]) => l);
  checks.push({ id: 'env', label: 'Server settings', status: missing.length ? 'problem' : 'ok', detail: missing.length ? 'Missing in Vercel: ' + missing.join(', ') : 'All required settings are present.', ms: 0 });
  const mmiss = MPESA.filter((k) => !env[k]);
  checks.push({ id: 'mpesa_env', label: 'M-Pesa settings', status: mmiss.length ? 'warning' : 'ok', detail: mmiss.length ? 'Not set yet: ' + mmiss.join(', ') : 'M-Pesa settings are present (' + (env.DARAJA_ENV === 'production' ? 'live' : 'sandbox/test') + ' mode).', ms: 0 });

  const pmiss = ['VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY', 'CRON_SECRET'].filter((k) => !env[k]);
  checks.push({ id: 'push_env', label: 'Phone reminder settings', status: pmiss.length ? 'warning' : 'ok', detail: pmiss.length ? 'Not set yet: ' + pmiss.join(', ') : 'Reminder keys are present.', ms: 0 });

  const dbReady = !!(env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY);
  if (dbReady) {
    const tableChecks = TABLES.map(([t, label, sql]) => timed('table_' + t, label, async () => {
      try { await supabase(t + '?select=*&limit=1', { method: 'GET' }); return { status: 'ok', detail: 'Reachable.' }; }
      catch (e) { return { status: t === 'orders' ? 'problem' : 'warning', detail: 'Not set up yet. Run ' + sql + ' SQL in Supabase.' }; }
    }));
    const authCheck = timed('auth', 'User accounts service', async () => {
      const r = await fetch(env.SUPABASE_URL.replace(/\/$/, '') + '/auth/v1/admin/users?per_page=1', { headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: 'Bearer ' + env.SUPABASE_SERVICE_ROLE_KEY } });
      return r.ok ? { status: 'ok', detail: 'Sign-in service is responding.' } : { status: 'problem', detail: 'Sign-in service answered with an error (' + r.status + ').' };
    });
    const payCheck = timed('payments', 'Recent payments', async () => {
      const since = new Date(Date.now() - 7 * 86400000).toISOString();
      const rows = await supabase('orders?select=status,created_at&created_at=gte.' + encodeURIComponent(since) + '&limit=1000', { method: 'GET' }) || [];
      const stuck = rows.filter((o) => o.status === 'pending' && Date.now() - new Date(o.created_at).getTime() > 3600000).length;
      const lost = rows.filter((o) => ['failed', 'cancelled', 'expired'].includes(o.status)).length;
      const paid = rows.filter((o) => ['paid', 'fulfilled'].includes(o.status)).length;
      if (!rows.length) return { status: 'ok', detail: 'No orders in the last 7 days.' };
      const rate = Math.round((lost / Math.max(1, lost + paid)) * 100);
      if (stuck) return { status: 'warning', detail: stuck + ' order' + (stuck > 1 ? 's' : '') + ' still waiting for a payment answer after an hour. A payment confirmation may not be reaching the site.' };
      if (lost + paid >= 5 && rate >= 50) return { status: 'warning', detail: rate + '% of payment attempts failed in the last 7 days.' };
      return { status: 'ok', detail: paid + ' paid, ' + lost + ' failed in the last 7 days.' };
    });
    checks.push(...await Promise.all([...tableChecks, authCheck, payCheck]));
  } else {
    checks.push({ id: 'db', label: 'Database', status: 'problem', detail: 'Cannot test: database settings are missing.', ms: 0 });
  }

  if (env.DARAJA_CONSUMER_KEY && env.DARAJA_CONSUMER_SECRET) {
    checks.push(await timed('daraja', 'M-Pesa (Daraja) connection', async () => {
      await darajaAccessToken();
      return { status: 'ok', detail: 'Safaricom accepted the credentials.' };
    }));
  } else {
    checks.push({ id: 'daraja', label: 'M-Pesa (Daraja) connection', status: 'warning', detail: 'Cannot test: M-Pesa credentials are not set.', ms: 0 });
  }

  const host = req.headers.host;
  if (host && /^[a-z0-9.-]+(:\d+)?$/i.test(host)) {
    const proto = /^localhost|^127\./.test(host) ? 'http' : 'https';
    const pages = await Promise.all(['/', '/manifest.webmanifest', '/sw.js'].map((p) => timed('page' + p, p === '/' ? 'Website home page' : p === '/sw.js' ? 'App worker (sw.js)' : 'App manifest', async () => {
      const r = await fetch(proto + '://' + host + p, { redirect: 'follow' });
      return r.ok ? { status: 'ok', detail: 'Loads normally.' } : { status: 'problem', detail: 'Answered with error ' + r.status + '.' };
    })));
    checks.push(...pages);
  }

  const bad = checks.filter((c) => c.status === 'problem').length, warn = checks.filter((c) => c.status === 'warning').length;
  return json(res, 200, { overall: bad ? 'problem' : warn ? 'warning' : 'ok', problems: bad, warnings: warn, checked_at: new Date().toISOString(), checks });
};
