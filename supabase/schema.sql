-- Wave private workspace foundation
-- Run this in the Supabase SQL editor for the project connected to Wave.

create table if not exists public.workspace_states (
  user_id uuid primary key references auth.users(id) on delete cascade,
  payload jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

alter table public.workspace_states enable row level security;

drop policy if exists "Users can read their own Wave workspace" on public.workspace_states;
create policy "Users can read their own Wave workspace"
on public.workspace_states for select
to authenticated
using ((select auth.uid()) = user_id);

drop policy if exists "Users can create their own Wave workspace" on public.workspace_states;
create policy "Users can create their own Wave workspace"
on public.workspace_states for insert
to authenticated
with check ((select auth.uid()) = user_id);

drop policy if exists "Users can update their own Wave workspace" on public.workspace_states;
create policy "Users can update their own Wave workspace"
on public.workspace_states for update
to authenticated
using ((select auth.uid()) = user_id)
with check ((select auth.uid()) = user_id);

revoke all on table public.workspace_states from anon;
grant select, insert, update on table public.workspace_states to authenticated;

-- Shared workspace, invitations, brand, scheduling, and notifications foundation.
create table if not exists public.workspaces (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 2 and 100),
  workspace_type text not null default 'Growth workspace',
  owner_id uuid not null references auth.users(id) on delete restrict,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.workspace_members (
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null check (role in ('Owner', 'Manager', 'Reviewer', 'Viewer')),
  joined_at timestamptz not null default now(),
  primary key (workspace_id, user_id)
);
create index if not exists workspace_members_user_id_idx on public.workspace_members(user_id);

create table if not exists public.workspace_invitations (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  email text not null check (char_length(email) between 3 and 320),
  role text not null check (role in ('Manager', 'Reviewer', 'Viewer')),
  invite_code uuid not null default gen_random_uuid() unique,
  invited_by uuid not null references auth.users(id) on delete cascade,
  status text not null default 'Pending' check (status in ('Pending', 'Accepted', 'Cancelled', 'Expired')),
  expires_at timestamptz not null default (now() + interval '7 days'),
  created_at timestamptz not null default now()
);
create index if not exists workspace_invitations_workspace_id_idx on public.workspace_invitations(workspace_id);
create unique index if not exists workspace_invitations_pending_email_idx on public.workspace_invitations(workspace_id, lower(email)) where status = 'Pending';

create table if not exists public.workspace_documents (
  workspace_id uuid primary key references public.workspaces(id) on delete cascade,
  payload jsonb not null default '{}'::jsonb,
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now()
);

create table if not exists public.brand_profiles (
  workspace_id uuid primary key references public.workspaces(id) on delete cascade,
  profile jsonb not null default '{}'::jsonb,
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now()
);

create table if not exists public.scheduled_jobs (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  client_id bigint not null,
  name text not null check (char_length(name) between 2 and 120),
  workflow text not null,
  cadence text not null,
  next_run_at timestamptz,
  enabled boolean not null default true,
  notify_members boolean not null default true,
  last_run_at timestamptz,
  created_by uuid not null references auth.users(id) on delete restrict,
  created_at timestamptz not null default now()
);
create index if not exists scheduled_jobs_workspace_id_idx on public.scheduled_jobs(workspace_id);
create index if not exists scheduled_jobs_due_idx on public.scheduled_jobs(next_run_at) where enabled = true;
create unique index if not exists scheduled_jobs_workspace_client_idx on public.scheduled_jobs(workspace_id, client_id);

create table if not exists public.notifications (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  title text not null check (char_length(title) between 1 and 160),
  detail text not null default '',
  destination text not null default 'Command Center',
  level text not null default 'standard' check (level in ('standard', 'urgent')),
  read_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists notifications_user_created_idx on public.notifications(user_id, created_at desc);
create index if not exists notifications_unread_idx on public.notifications(user_id, created_at desc) where read_at is null;

-- Compute recurring reminder times in UTC for both browser edits and cron runs.
create or replace function public.wave_next_reminder(cadence text, after_time timestamptz)
returns timestamptz language plpgsql immutable set search_path = '' as $$
declare
  utc_time timestamp := after_time at time zone 'UTC';
  clock_parts text[] := regexp_match(cadence, 'at ([01][0-9]|2[0-3]):([0-5][0-9])$', 'i');
  candidate timestamp;
begin
  candidate := utc_time::date + make_time(coalesce(clock_parts[1]::int, 9), coalesce(clock_parts[2]::int, 0), 0);
  if candidate <= utc_time then candidate := candidate + interval '1 day'; end if;
  while (cadence ilike 'Weekdays%' and extract(isodow from candidate) > 5)
     or (cadence ilike 'Mondays%' and extract(isodow from candidate) <> 1)
     or (cadence ilike 'Fridays%' and extract(isodow from candidate) <> 5)
  loop
    candidate := candidate + interval '1 day';
  end loop;
  return candidate at time zone 'UTC';
end;
$$;

create or replace function public.wave_set_reminder_time()
returns trigger language plpgsql set search_path = '' as $$
begin
  if not new.enabled then return new; end if;
  if tg_op = 'INSERT' then
    new.next_run_at := public.wave_next_reminder(new.cadence, statement_timestamp());
  elsif not old.enabled or new.cadence is distinct from old.cadence then
    new.next_run_at := public.wave_next_reminder(new.cadence, statement_timestamp());
  end if;
  return new;
end;
$$;

drop trigger if exists wave_set_reminder_time on public.scheduled_jobs;
create trigger wave_set_reminder_time before insert or update of cadence, enabled
on public.scheduled_jobs for each row execute function public.wave_set_reminder_time();

create or replace function public.is_workspace_member(target_workspace_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.workspace_members
    where workspace_id = target_workspace_id and user_id = (select auth.uid())
  );
$$;

create or replace function public.has_workspace_role(target_workspace_id uuid, allowed_roles text[])
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.workspace_members
    where workspace_id = target_workspace_id
      and user_id = (select auth.uid())
      and role = any(allowed_roles)
  );
$$;

create or replace function public.wave_deliver_reminder(job public.scheduled_jobs)
returns integer language plpgsql set search_path = '' as $$
declare delivered integer;
begin
  if not job.notify_members then return 0; end if;
  insert into public.notifications(workspace_id, user_id, title, detail, destination)
  select job.workspace_id, member.user_id, left(job.workflow || ' reminder', 160), job.name,
    case job.workflow
      when 'Daily briefing' then 'Briefing'
      when 'Campaign report' then 'Analytics'
      when 'Community digest' then 'Community'
      when 'Partnership follow-up' then 'Partnerships'
      else 'Command Center'
    end
  from public.workspace_members member where member.workspace_id = job.workspace_id;
  get diagnostics delivered = row_count;
  return delivered;
end;
$$;

create or replace function public.wave_run_due_reminders()
returns jsonb language plpgsql set search_path = '' as $$
declare
  job public.scheduled_jobs;
  run_at timestamptz := statement_timestamp();
  jobs_run integer := 0;
  notifications_created integer := 0;
begin
  for job in
    select * from public.scheduled_jobs
    where enabled and next_run_at <= run_at
    order by next_run_at, id limit 100
    for update skip locked
  loop
    notifications_created := notifications_created + public.wave_deliver_reminder(job);
    update public.scheduled_jobs
      set last_run_at = run_at, next_run_at = public.wave_next_reminder(job.cadence, run_at)
      where id = job.id;
    jobs_run := jobs_run + 1;
  end loop;
  return jsonb_build_object('jobsRun', jobs_run, 'notificationsCreated', notifications_created, 'completedAt', run_at);
end;
$$;

create or replace function public.wave_send_reminder_now(target_job_id uuid)
returns integer language plpgsql security definer set search_path = '' as $$
declare job public.scheduled_jobs;
begin
  select * into job from public.scheduled_jobs
  where id = target_job_id and enabled
    and public.has_workspace_role(workspace_id, array['Owner','Manager'])
  for update;
  if not found then raise exception 'Reminder is unavailable for this account'; end if;
  if not job.notify_members then return 0; end if;
  if job.last_run_at > statement_timestamp() - interval '1 minute' then
    raise exception 'This reminder was sent less than a minute ago';
  end if;
  update public.scheduled_jobs set last_run_at = statement_timestamp() where id = job.id;
  return public.wave_deliver_reminder(job);
end;
$$;

create or replace function public.bootstrap_wave_workspace(workspace_name text, workspace_kind text default 'Growth workspace')
returns uuid language plpgsql security definer set search_path = '' as $$
declare new_workspace_id uuid;
begin
  if (select auth.uid()) is null then raise exception 'Authentication required'; end if;
  insert into public.workspaces(name, workspace_type, owner_id)
  values (left(trim(workspace_name), 100), left(trim(workspace_kind), 80), (select auth.uid()))
  returning id into new_workspace_id;
  insert into public.workspace_members(workspace_id, user_id, role) values (new_workspace_id, (select auth.uid()), 'Owner');
  insert into public.workspace_documents(workspace_id, updated_by) values (new_workspace_id, (select auth.uid()));
  insert into public.brand_profiles(workspace_id, updated_by) values (new_workspace_id, (select auth.uid()));
  return new_workspace_id;
end;
$$;

create or replace function public.accept_wave_invitation(code uuid)
returns uuid language plpgsql security definer set search_path = '' as $$
declare invitation public.workspace_invitations%rowtype;
begin
  if (select auth.uid()) is null then raise exception 'Authentication required'; end if;
  select * into invitation from public.workspace_invitations
  where invite_code = code
    and ((status = 'Pending' and expires_at > now()) or status = 'Accepted')
  for update;
  if invitation.id is null then raise exception 'Invitation is invalid or expired'; end if;
  if lower(invitation.email) <> lower(coalesce((select auth.jwt() ->> 'email'), '')) then raise exception 'Sign in with the invited email address'; end if;
  if invitation.status = 'Accepted' then
    if not public.is_workspace_member(invitation.workspace_id) then raise exception 'Invitation is invalid or expired'; end if;
    return invitation.workspace_id;
  end if;
  insert into public.workspace_members(workspace_id, user_id, role)
  values (invitation.workspace_id, (select auth.uid()), invitation.role)
  on conflict (workspace_id, user_id) do nothing;
  update public.workspace_invitations set status = 'Accepted' where id = invitation.id;
  return invitation.workspace_id;
end;
$$;

create or replace function public.wave_workspace_roster(target_workspace_id uuid)
returns table (user_id uuid, role text, email text)
language sql stable security definer set search_path = '' as $$
  select m.user_id, m.role,
    case when m.user_id = (select auth.uid())
      or (select public.has_workspace_role(target_workspace_id, array['Owner','Manager']))
      then u.email::text else null end
  from public.workspace_members m
  join auth.users u on u.id = m.user_id
  where m.workspace_id = target_workspace_id
    and (select public.is_workspace_member(target_workspace_id))
  order by m.joined_at, m.user_id;
$$;

alter table public.workspaces enable row level security;
alter table public.workspace_members enable row level security;
alter table public.workspace_invitations enable row level security;
alter table public.workspace_documents enable row level security;
alter table public.brand_profiles enable row level security;
alter table public.scheduled_jobs enable row level security;
alter table public.notifications enable row level security;

drop policy if exists "Members can read workspaces" on public.workspaces;
create policy "Members can read workspaces" on public.workspaces for select to authenticated using ((select public.is_workspace_member(id)));
drop policy if exists "Owners can update workspaces" on public.workspaces;
create policy "Owners can update workspaces" on public.workspaces for update to authenticated using ((select public.has_workspace_role(id, array['Owner']))) with check ((select public.has_workspace_role(id, array['Owner'])));

drop policy if exists "Members can read memberships" on public.workspace_members;
create policy "Members can read memberships" on public.workspace_members for select to authenticated using ((select public.is_workspace_member(workspace_id)));
drop policy if exists "Owners can manage memberships" on public.workspace_members;
create policy "Owners can manage memberships" on public.workspace_members for all to authenticated using ((select public.has_workspace_role(workspace_id, array['Owner']))) with check ((select public.has_workspace_role(workspace_id, array['Owner'])));

drop policy if exists "Members can read invitations" on public.workspace_invitations;
create policy "Members can read invitations" on public.workspace_invitations for select to authenticated using ((select public.has_workspace_role(workspace_id, array['Owner','Manager'])));
drop policy if exists "Managers can create invitations" on public.workspace_invitations;
create policy "Managers can create invitations" on public.workspace_invitations for insert to authenticated with check (invited_by = (select auth.uid()) and (select public.has_workspace_role(workspace_id, array['Owner','Manager'])));
drop policy if exists "Managers can update invitations" on public.workspace_invitations;
create policy "Managers can update invitations" on public.workspace_invitations for update to authenticated using ((select public.has_workspace_role(workspace_id, array['Owner','Manager']))) with check ((select public.has_workspace_role(workspace_id, array['Owner','Manager'])));

drop policy if exists "Members can read workspace documents" on public.workspace_documents;
create policy "Members can read workspace documents" on public.workspace_documents for select to authenticated using ((select public.is_workspace_member(workspace_id)));
drop policy if exists "Managers can write workspace documents" on public.workspace_documents;
create policy "Managers can write workspace documents" on public.workspace_documents for all to authenticated using ((select public.has_workspace_role(workspace_id, array['Owner','Manager']))) with check (updated_by = (select auth.uid()) and (select public.has_workspace_role(workspace_id, array['Owner','Manager'])));

drop policy if exists "Members can read brand profiles" on public.brand_profiles;
create policy "Members can read brand profiles" on public.brand_profiles for select to authenticated using ((select public.is_workspace_member(workspace_id)));
drop policy if exists "Managers can write brand profiles" on public.brand_profiles;
create policy "Managers can write brand profiles" on public.brand_profiles for all to authenticated using ((select public.has_workspace_role(workspace_id, array['Owner','Manager']))) with check (updated_by = (select auth.uid()) and (select public.has_workspace_role(workspace_id, array['Owner','Manager'])));

drop policy if exists "Members can read schedules" on public.scheduled_jobs;
create policy "Members can read schedules" on public.scheduled_jobs for select to authenticated using ((select public.is_workspace_member(workspace_id)));
drop policy if exists "Managers can manage schedules" on public.scheduled_jobs;
drop policy if exists "Managers can create schedules" on public.scheduled_jobs;
create policy "Managers can create schedules" on public.scheduled_jobs for insert to authenticated with check (created_by = (select auth.uid()) and (select public.has_workspace_role(workspace_id, array['Owner','Manager'])));
drop policy if exists "Managers can update schedules" on public.scheduled_jobs;
create policy "Managers can update schedules" on public.scheduled_jobs for update to authenticated using ((select public.has_workspace_role(workspace_id, array['Owner','Manager']))) with check ((select public.has_workspace_role(workspace_id, array['Owner','Manager'])));

drop policy if exists "Members can read own notifications" on public.notifications;
create policy "Members can read own notifications" on public.notifications for select to authenticated using (user_id = (select auth.uid()) and (select public.is_workspace_member(workspace_id)));
drop policy if exists "Members can update own notifications" on public.notifications;
create policy "Members can update own notifications" on public.notifications for update to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

revoke all on public.workspaces, public.workspace_members, public.workspace_invitations, public.workspace_documents, public.brand_profiles, public.scheduled_jobs, public.notifications from anon;
grant select, insert, update, delete on public.workspaces, public.workspace_members, public.workspace_invitations, public.workspace_documents, public.brand_profiles, public.scheduled_jobs, public.notifications to authenticated;
revoke update on public.scheduled_jobs from authenticated;
grant update (name, workflow, cadence, enabled, notify_members) on public.scheduled_jobs to authenticated;
grant execute on function public.bootstrap_wave_workspace(text, text), public.accept_wave_invitation(uuid) to authenticated;
revoke execute on function public.wave_workspace_roster(uuid) from public, anon;
grant execute on function public.wave_workspace_roster(uuid) to authenticated;
revoke execute on function public.wave_deliver_reminder(public.scheduled_jobs), public.wave_run_due_reminders(), public.wave_send_reminder_now(uuid) from public, anon, authenticated;
grant execute on function public.wave_deliver_reminder(public.scheduled_jobs), public.wave_run_due_reminders() to service_role;
grant execute on function public.wave_send_reminder_now(uuid) to authenticated;
revoke execute on function public.wave_next_reminder(text, timestamptz) from public, anon;
grant execute on function public.wave_next_reminder(text, timestamptz) to authenticated, service_role;
grant select, update on public.scheduled_jobs to service_role;
grant select on public.workspace_members to service_role;
grant insert on public.notifications to service_role;

-- The shared document stores invoice drafts. Only this ledger determines approvals.
create table if not exists public.finance_reviews (
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  invoice_id bigint not null,
  evidence jsonb not null,
  reviewer_ids uuid[] not null,
  paid_at timestamptz,
  primary key (workspace_id, invoice_id)
);
alter table public.finance_reviews enable row level security;
drop policy if exists "Members can read finance reviews" on public.finance_reviews;
create policy "Members can read finance reviews" on public.finance_reviews
  for select to authenticated using ((select public.is_workspace_member(workspace_id)));
revoke all on public.finance_reviews from public, anon, authenticated;
grant select on public.finance_reviews to authenticated;

create or replace function public.wave_review_invoice(
  target_workspace uuid, target_invoice bigint, expected_evidence jsonb, record_payment boolean default false
)
returns public.finance_reviews
language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := auth.uid();
  doc jsonb;
  invoice jsonb;
  invoice_evidence jsonb;
  review public.finance_reviews;
begin
  if not public.has_workspace_role(target_workspace, array['Owner','Manager']) then
    raise exception 'An owner or manager must review this invoice';
  end if;

  select payload into doc from public.workspace_documents
    where workspace_id = target_workspace for update;
  select item into invoice from jsonb_array_elements(doc -> 'invoices') as item
    where item ->> 'id' = target_invoice::text;
  if invoice is null or invoice ->> 'matchStatus' is distinct from 'Matched' then
    raise exception 'Save and match the invoice evidence before approval';
  end if;

  invoice_evidence := jsonb_build_object(
    'vendor', invoice -> 'vendor', 'amount', invoice -> 'amount', 'due', invoice -> 'due',
    'reference', invoice -> 'reference', 'deliverable', invoice -> 'deliverable'
  );
  if invoice_evidence is distinct from expected_evidence then
    raise exception 'Invoice details changed. Reload before reviewing';
  end if;

  select * into review from public.finance_reviews
    where workspace_id = target_workspace and invoice_id = target_invoice;
  if review.paid_at is not null or invoice ->> 'status' = 'Paid' then
    raise exception 'Payment is already recorded';
  end if;
  if review.evidence is distinct from invoice_evidence then
    review.reviewer_ids := array[]::uuid[];
  end if;

  if record_payment then
    if cardinality(review.reviewer_ids) <> 2 then
      raise exception 'Two distinct approvals are required before recording payment';
    end if;
    update public.finance_reviews set paid_at = statement_timestamp()
      where workspace_id = target_workspace and invoice_id = target_invoice returning * into review;
  elsif actor = any(review.reviewer_ids) then
    raise exception 'You already approved this invoice. Ask another owner or manager';
  elsif cardinality(review.reviewer_ids) >= 2 then
    raise exception 'This invoice already has two approvals';
  else
    insert into public.finance_reviews(workspace_id, invoice_id, evidence, reviewer_ids)
      values (target_workspace, target_invoice, invoice_evidence, array_append(review.reviewer_ids, actor))
      on conflict (workspace_id, invoice_id) do update
        set evidence = excluded.evidence, reviewer_ids = excluded.reviewer_ids
      returning * into review;
  end if;
  return review;
end;
$$;
revoke execute on function public.wave_review_invoice(uuid, bigint, jsonb, boolean) from public, anon;
grant execute on function public.wave_review_invoice(uuid, bigint, jsonb, boolean) to authenticated;
