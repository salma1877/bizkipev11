const { json, adminGuard, logActivity, supabase } = require('../_lib');

const LEVELS = new Set(['info', 'success', 'warning']);
function cleanLink(u) {
  u = String(u || '').trim();
  if (!u) return '';
  if (u.startsWith('/') && !u.startsWith('//')) return u.slice(0, 300);
  try { const p = new URL(u); if (p.protocol === 'https:') return p.href.slice(0, 300); } catch (e) {}
  return null;
}

module.exports = async function handler(req, res) {
  if (!(await adminGuard(req, res))) return;
  try {
    if (req.method === 'GET') {
      const rows = await supabase('site_announcement?select=message,level,link_url,link_label,active,ends_at,updated_at&id=eq.1&limit=1', { method: 'GET' });
      return json(res, 200, { announcement: (rows && rows[0]) || null });
    }
    if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' });
    const b = req.body || {};
    if (b.action === 'turn_off') {
      await supabase('site_announcement?id=eq.1', { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ active: false, updated_at: new Date().toISOString() }) });
      await logActivity(req, 'announcement_off', 'Turned the site announcement off', null, true);
      return json(res, 200, { ok: true });
    }
    if (b.action !== 'save') return json(res, 400, { error: 'Unsupported action.' });
    const message = String(b.message || '').replace(/\s+/g, ' ').trim();
    if (!message) return json(res, 400, { error: 'Write the announcement text first.' });
    if (message.length > 200) return json(res, 400, { error: 'Keep the announcement under 200 characters.' });
    const level = LEVELS.has(b.level) ? b.level : 'info';
    const link = cleanLink(b.link_url);
    if (link === null) return json(res, 400, { error: 'The link must start with https:// or be a page on this site like /support.' });
    const label = String(b.link_label || '').trim().slice(0, 40);
    let ends = null;
    if (b.ends_at) {
      const t = new Date(b.ends_at);
      if (isNaN(t.getTime())) return json(res, 400, { error: 'That end date is not valid.' });
      ends = t.toISOString();
    }
    const row = { id: 1, message, level, link_url: link, link_label: link ? (label || 'Learn more') : '', active: b.active !== false, ends_at: ends, updated_at: new Date().toISOString() };
    await supabase('site_announcement?on_conflict=id', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify(row) });
    await logActivity(req, 'announcement_saved', (row.active ? 'Published: ' : 'Saved (off): ') + message.slice(0, 120), null, true);
    return json(res, 200, { ok: true, announcement: row });
  } catch (error) {
    console.error('admin announcement error:', error.message);
    return json(res, 503, { error: 'Could not reach the announcement table. Run the v6.7 SQL in Supabase first.', setup_needed: true });
  }
};
