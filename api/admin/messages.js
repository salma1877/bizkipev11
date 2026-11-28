const { json, adminGuard, logActivity, supabase } = require('../_lib');

const STATUSES = new Set(['new', 'read', 'replied', 'archived']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

module.exports = async function handler(req, res) {
  if (!(await adminGuard(req, res))) return;
  try {
    if (req.method === 'GET') {
      const filter = String(req.query.status || '');
      let q = 'feedback_messages?select=id,created_at,kind,message,contact,page,status&order=created_at.desc&limit=100';
      if (filter === 'open') q += '&status=in.(new,read)';
      else if (STATUSES.has(filter)) q += '&status=eq.' + filter;
      const rows = await supabase(q, { method: 'GET' }) || [];
      const fresh = await supabase('feedback_messages?select=id&status=eq.new&limit=500', { method: 'GET' }) || [];
      return json(res, 200, { messages: rows, new_count: fresh.length });
    }
    if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' });
    const b = req.body || {};
    const id = String(b.id || '');
    if (!UUID.test(id)) return json(res, 400, { error: 'Invalid message.' });
    if (b.action === 'set_status') {
      if (!STATUSES.has(b.status)) return json(res, 400, { error: 'Invalid status.' });
      await supabase('feedback_messages?id=eq.' + id, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ status: b.status }) });
      return json(res, 200, { ok: true });
    }
    if (b.action === 'delete') {
      await supabase('feedback_messages?id=eq.' + id, { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
      await logActivity(req, 'message_deleted', 'Deleted a message from the inbox', null, true);
      return json(res, 200, { ok: true });
    }
    return json(res, 400, { error: 'Unsupported action.' });
  } catch (error) {
    console.error('admin messages error:', error.message);
    if (req.method === 'GET') return json(res, 200, { messages: [], new_count: 0, setup_needed: true });
    return json(res, 503, { error: 'Could not update the inbox. Run the v6.7 SQL in Supabase first.' });
  }
};
