// One serverless function for three admin tools (Vercel's free plan allows only 12 functions).
// Usage: /api/admin/site?part=announcement | messages | health
const { json } = require('../_lib');
const push = require('../_site/push');
const parts = {
  announcement: require('../_site/announcement'),
  messages: require('../_site/messages'),
  health: require('../_site/health')
};
module.exports = async function handler(req, res) {
  if (req.query && req.query.part === 'cron') return push.cron(req, res); // daily reminder job, protected by CRON_SECRET
  const fn = parts[String((req.query || {}).part || '')];
  if (!fn) return json(res, 404, { error: 'Unknown section.' });
  return fn(req, res);
};
