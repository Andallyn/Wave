import assert from 'node:assert/strict';
import test from 'node:test';
import runSchedules from '../api/run-schedules.js';

test('cron authenticates before asking Postgres to process reminders', async (t) => {
  t.mock.property(process, 'env', {
    ...process.env,
    CRON_SECRET: 'test-only',
    SUPABASE_URL: 'https://test.example/',
    SUPABASE_SERVICE_ROLE_KEY: 'test-service-role'
  });
  const result = { jobsRun: 1, notificationsCreated: 2 };
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json(result));
  const response = () => ({
    status(code) { this.code = code; return this; },
    setHeader() {},
    end(body) { this.body = JSON.parse(body); }
  });

  const rejected = response();
  await runSchedules({ method: 'GET', headers: {} }, rejected);
  assert.equal(rejected.code, 401);
  assert.equal(fetch.mock.callCount(), 0);

  const accepted = response();
  await runSchedules({ method: 'GET', headers: { authorization: 'Bearer test-only' } }, accepted);
  assert.equal(accepted.code, 200);
  assert.deepEqual(accepted.body, result);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(fetch.mock.calls[0].arguments[0], 'https://test.example/rest/v1/rpc/wave_run_due_reminders');
  assert.equal(fetch.mock.calls[0].arguments[1].method, 'POST');
});
