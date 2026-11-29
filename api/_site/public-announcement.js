const { supabase } = require('../_lib');

// Public: returns the live site announcement (or none). Cached briefly at the edge.
module.exports = async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=60');
  if (req.method !== 'GET') { res.statusCode = 405; return res.end(JSON.stringify({ error: 'Method not allowed' })); }
  try {
    const rows = await supabase('site_announcement?select=message,level,link_url,link_label,active,ends_at,updated_at&id=eq.1&limit=1', { method: 'GET' });
    const a = rows && rows[0];
    const live = a && a.active && a.message && (!a.ends_at || new Date(a.ends_at).getTime() > Date.now());
    return res.end(JSON.stringify({ announcement: live ? { message: a.message, level: a.level, link_url: a.link_url, link_label: a.link_label, key: a.updated_at } : null }));
  } catch (error) {
    return res.end(JSON.stringify({ announcement: null }));
  }
};
