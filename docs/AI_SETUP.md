# Configure Wave AI generation

Wave's AI gateway is disabled until cloud authentication and server environment variables are configured.

## Requirements

1. Complete [CLOUD_SETUP.md](CLOUD_SETUP.md).
2. Reuse this Wave project's server-side OpenAI API key, or create a dedicated key for a new environment.
3. In Vercel project settings, add:
   - `OPENAI_API_KEY`
   - `SUPABASE_URL`
   - `SUPABASE_ANON_KEY`
   - optional `OPENAI_MODEL` (defaults to `gpt-5.6-luna`)
4. Redeploy Wave.

Do not put `OPENAI_API_KEY` in `config.js`, GitHub, browser storage, or frontend code.

## Security behavior

The endpoint:

- accepts POST requests only
- requires a Supabase bearer session
- verifies the session directly with Supabase
- accepts only `content_draft` and `marketing_plan`
- truncates every supplied context field
- limits each authenticated user to six requests per minute per warm instance
- uses a strict JSON schema
- returns no OpenAI credentials or raw provider errors
- produces drafts and advice for human review. It never sends messages, publishes, or buys ads.
- sends only bounded business context and, when available, one relevant self-reported result; it opts out of storing Responses API response objects

The in-memory rate limit is an initial abuse control. Before a large public launch, replace it with a durable distributed limiter and set OpenAI project budgets and alerts.

## Test

Sign in to Wave, open Content Studio, and generate a draft. Audit evidence should identify OpenAI and the configured model. Sign out and repeat; Wave should use the demo generator and record an AI fallback diagnostic.

For the owner workflow, open **Marketing Aide**, describe a business, select bookings or enquiries, and choose a channel. Generate a plan, review the copy and log an observed result (zero is valid). Generate the next plan for the same business and goal. The request can use the latest matching AI plan result as one data point, not as proof of causality or a forecast. Results are manual and live in the existing workspace document. Signed-out users can try separately labeled starter plans without calling OpenAI.
