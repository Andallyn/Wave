import assert from 'node:assert/strict';
import test from 'node:test';
import handler from '../api/generate.js';

const plan = { title: 'Share Thursday openings', why: 'You have availability.', action: 'Post one update.', draft: 'Reply to ask about Thursday.', measure: 'Count bookings from replies.' };
const brief = { business: 'A local salon', goal: 'bookings', channel: 'Instagram', situation: 'Thursday appointments are open' };
const providerResponse = (result) => ({ status: 'completed', output: [{ type: 'reasoning' }, { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify(result) }] }] });

test('gateway validates input and returns both AI tasks using raw Responses API output', async (t) => {
  const env = { OPENAI_API_KEY: 'test-key', OPENAI_MODEL: 'test-model', SUPABASE_URL: 'https://supabase.example.test', SUPABASE_ANON_KEY: 'test-anon' };
  for (const [key, value] of Object.entries(env)) {
    const prior = process.env[key];
    process.env[key] = value;
    t.after(() => { if (prior === undefined) delete process.env[key]; else process.env[key] = prior; });
  }
  let provider = providerResponse(plan);
  let authStatus = 200;
  let calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, options });
    return url.endsWith('/auth/v1/user')
      ? Response.json({ id: 'test-member' }, { status: authStatus })
      : Response.json(provider);
  });
  async function invoke(body, authorization = 'Bearer test-session', method = 'POST') {
    const headers = {};
    const res = { status(code) { this.code = code; return this; }, setHeader(key, value) { headers[key] = value; }, end(value) { return { code: this.code, data: JSON.parse(value), headers }; } };
    return handler({ body, method, headers: { authorization } }, res);
  }

  assert.equal((await invoke({}, '', 'GET')).code, 405);
  assert.equal((await invoke({}, '')).code, 401);
  assert.equal((await invoke({ task: 'marketing_plan', brief: { ...brief, channel: 'invalid' } })).code, 400);
  assert.equal(calls.length, 0);
  authStatus = 401;
  assert.equal((await invoke({ task: 'marketing_plan', brief })).code, 401);
  assert.equal(calls.length, 1);
  authStatus = 200;

  calls = [];
  const first = await invoke({ task: 'marketing_plan', brief: { ...brief, situation: 'x'.repeat(800), contacts: 'do not forward' }, previousResult: { count: 0, action: 'Ask for bookings', note: 'No replies', channel: 'Instagram', email: 'do not forward' } });
  assert.equal(first.code, 200);
  assert.deepEqual(first.data, { plan, model: 'test-model', reviewRequired: true });
  assert.equal(first.headers['Cache-Control'], 'no-store');
  const request = JSON.parse(calls[1].options.body);
  const input = JSON.parse(request.input);
  assert.equal(request.store, false);
  assert.equal(request.text.format.name, 'wave_marketing_plan');
  assert.equal(input.brief.situation.length, 400);
  assert.equal(input.brief.budget, 'No paid spend');
  assert.deepEqual(input.previousResult, { count: 0, action: 'Ask for bookings', note: 'No replies', channel: 'Instagram', reportedByOwner: true });
  assert.doesNotMatch(request.input, /do not forward|test-session|test-key/);

  provider = { output: [{ type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal: 'not available' }] }] };
  assert.equal((await invoke({ task: 'marketing_plan', brief })).code, 502);
  provider = providerResponse({ ...plan, draft: '' });
  assert.equal((await invoke({ task: 'marketing_plan', brief })).code, 502);
  provider = providerResponse({ title: 'A draft', channel: 'LinkedIn', campaign: 'Unassigned', copy: 'A sample post.' });
  const draft = await invoke({ task: 'content_draft', brief: { goal: 'Introduce the business' } });
  assert.equal(draft.code, 200);
  assert.equal(draft.data.draft.title, 'A draft');
});
