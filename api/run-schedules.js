function json(res, status, body) {
  res.status(status).setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  return res.end(JSON.stringify(body));
}

module.exports = async function handler(req, res) {
  if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed.' });
  const cronSecret = process.env.CRON_SECRET;
  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!cronSecret || !supabaseUrl || !serviceRoleKey) return json(res, 503, { error: 'Background scheduling is not configured.' });
  if (req.headers.authorization !== `Bearer ${cronSecret}`) return json(res, 401, { error: 'Unauthorized.' });

  const headers = { Authorization: `Bearer ${serviceRoleKey}`, apikey: serviceRoleKey, 'Content-Type': 'application/json' };
  try {
    const result = await fetch(`${supabaseUrl.replace(/\/$/, '')}/rest/v1/rpc/wave_run_due_reminders`, { method: 'POST', headers, body: '{}' });
    if (!result.ok) throw new Error(`Reminder processor failed (${result.status}).`);
    return json(res, 200, await result.json());
  } catch (error) {
    console.error('Wave scheduler error', error);
    return json(res, 500, { error: 'Background scheduling failed.' });
  }
};
