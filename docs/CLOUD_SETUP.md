# Connect Wave to Supabase

Wave works in local beta mode without Supabase. Complete these steps when you want real email accounts and private cloud workspaces.

## 1. Create the free project

1. Sign in at [supabase.com](https://supabase.com/).
2. Create a new project and keep its database password in a password manager.
3. Wait for the project to finish provisioning.

## 2. Create the secured workspace table

1. Open **SQL Editor** in Supabase.
2. Copy the complete contents of [../supabase/schema.sql](../supabase/schema.sql).
3. Run the SQL once.
4. Confirm that **Row Level Security** is enabled for `workspace_states`.

The policies support both the original private user document and shared workspaces. Membership and role checks are enforced in Postgres for workspace documents, invitations, brand profiles, schedules, and notifications.

## 3. Configure authentication URLs

In **Authentication → URL Configuration**:

- Set **Site URL** to the production Wave URL.
- Add the production URL and active Vercel preview pattern as allowed redirect URLs.
- Keep email confirmation enabled for public testing.

## 4. Add the public project settings

In **Project Settings → API**, copy:

- Project URL
- Public anon/publishable key

Put those values into `config.js` using [../config.example.js](../config.example.js) as the shape.

The URL and anon key are public browser settings. Security comes from the database RLS policies. **Never use or commit the service-role key.**

## 5. Deploy and verify

1. Redeploy Wave.
2. Open **Settings → Account & cloud**.
3. Create an account.
4. Confirm the email if required.
5. Sign in.
6. Choose **Import this browser workspace**.
7. Make one change, reload on another browser, sign in, and confirm it appears.
8. Complete the guided workspace setup while signed in so Wave can create the shared workspace.
9. In **Settings → Members & roles**, invite a second test email as **Viewer**, then choose **Copy link**. Share the link yourself.
10. Open the link in a separate browser profile. Confirm Wave opens account settings, then sign in with the invited email. If creating an account, confirm the email and reopen the invitation link if needed.
11. Confirm the invited account lands in the correct workspace, stays in it after reload, and cannot create a task. Change its role to **Manager** as the owner, reload in the second account, and confirm it can create a task. As the owner, reload and confirm the task appears.
12. Create and cancel a new invitation, then confirm the cancelled link cannot be used.
13. Sign out in the second profile and confirm it only shows that browser’s demo workspace.
14. Under **Schedules & notifications**, create a schedule and select **Send now**. Reload in the second account, open the notification bell, and confirm the reminder opens the right page. Pause the schedule and confirm **Send now** is disabled until you activate it again.

The shared document currently supports writes from Owners and Managers. Reviewer and Viewer accounts have read-only workspace access in the team beta. Apply the latest schema before testing this flow so the browser can read the roster through the membership-checked function.

## 6. Enable background reminders in Supabase

Run [supabase/enable-reminder-cron.sql](../supabase/enable-reminder-cron.sql) in the same Supabase project after applying `schema.sql`. It installs Supabase Cron if needed and registers the `wave-due-reminders` job. Confirm an active job and a successful run under **Integrations → Cron**. Repeat the setup for each Supabase environment that should deliver reminders.

Supabase checks for due reminders every five minutes, including while Wave is closed. Schedule times are in UTC. Open the notification bell to fetch new reminders. This job runs entirely in Postgres and needs neither `CRON_SECRET` nor `SUPABASE_SERVICE_ROLE_KEY` in Vercel.

The scheduler processes up to 100 due reminders per check. It delivers in-app notifications and advances the reminder times in the same database transaction, so a retry does not send the same scheduled reminder twice. After downtime, it sends one reminder per overdue schedule and advances to the next occurrence. **Send now** sends an immediate in-app reminder without moving the next planned time. Briefings and reports still open their corresponding pages for review.

To pause delivery for an entire environment, deactivate `wave-due-reminders` under **Integrations → Cron**. Team managers can pause individual reminders in Wave.

## Rollback

Clear the two values in `config.js` to return Wave to local beta mode. The dashboard continues working even if Supabase is unavailable.

## Verify finance approvals

Apply the latest `supabase/schema.sql` before releasing the finance update. The new finance review ledger is separate from the shared document. It counts distinct signed-in Owners or Managers and binds each approval to the invoice details. Older click counts do not carry over. Existing records marked paid remain visible as historical records.

In a test workspace, match an invoice to its evidence and approve it as one Owner or Manager. Confirm that account cannot add a second approval and that the invoice stays pending. Reload in a second Owner or Manager account, approve the invoice, and confirm it becomes ready to pay. A Viewer or Reviewer cannot approve. **Record external payment** is for recording a payment already made elsewhere.

## Current scope

This foundation stores one shared workspace document alongside normalized membership, invitation, brand, schedule, and notification records. Existing single-user `workspace_states` rows remain available as a compatibility fallback until a user completes shared workspace setup.
