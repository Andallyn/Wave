(() => {
  const config = window.WAVE_CONFIG || {};
  const configured = Boolean(config.supabaseUrl && config.supabaseAnonKey);
  let client = null;
  let session = null;
  let currentWorkspaceId = null;
  let currentRole = null;
  let saveTimer = null;
  let current = { mode: configured ? 'cloud' : 'local', configured, authenticated: false, email: '', message: configured ? 'Cloud configuration detected.' : 'Local beta mode' };

  const snapshot = () => ({ ...current });
  const requireClient = () => {
    if (!configured) throw new Error('Cloud sync is not configured yet.');
    if (!client) throw new Error('Cloud connection is still starting. Please try again.');
    return client;
  };
  const requireSession = () => {
    if (!session?.user) throw new Error('Sign in before saving a cloud workspace.');
    return session;
  };
  const setSession = (next) => {
    const signedOut = Boolean(session?.user && !next?.user);
    if (session?.user?.id !== next?.user?.id) {
      window.clearTimeout(saveTimer);
      currentWorkspaceId = null;
      currentRole = null;
    }
    session = next || null;
    current = {
      mode: configured ? 'cloud' : 'local',
      configured,
      authenticated: Boolean(session?.user),
      email: session?.user?.email || '',
      message: session?.user ? 'Private cloud workspace connected.' : configured ? 'Sign in to connect your private workspace.' : 'Local beta mode'
    };
    if (signedOut) window.dispatchEvent(new Event('wave-cloud-signout'));
  };

  const workspaceSelectionKey = () => `wave-active-workspace:${session.user.id}`;

  function selectWorkspace(id, role) {
    currentWorkspaceId = id;
    currentRole = role;
    try { window.sessionStorage.setItem(workspaceSelectionKey(), id); } catch {}
  }

  async function resolveWorkspace(preferredId = currentWorkspaceId) {
    requireClient(); requireSession();
    if (!preferredId) {
      try { preferredId = window.sessionStorage.getItem(workspaceSelectionKey()); } catch {}
    }
    const query = client.from('workspace_members').select('workspace_id, role, workspaces(name, workspace_type)').eq('user_id', session.user.id);
    if (preferredId) query.eq('workspace_id', preferredId);
    const { data, error } = await query.order('joined_at').limit(1).maybeSingle();
    if (error) {
      if (error.code === 'PGRST205' || error.code === '42P01') {
        currentWorkspaceId = null;
        currentRole = null;
        return null;
      }
      throw new Error(error.message);
    }
    if (!data && preferredId) {
      currentWorkspaceId = null;
      currentRole = null;
      try { window.sessionStorage.removeItem(workspaceSelectionKey()); } catch {}
      return resolveWorkspace(null);
    }
    currentWorkspaceId = data?.workspace_id || null;
    currentRole = data?.role || null;
    return data || null;
  }

  async function loadTeam() {
    const workspaceId = currentWorkspaceId;
    const canInvite = ['Owner', 'Manager'].includes(currentRole);
    const [roster, pending] = await Promise.all([
      client.rpc('wave_workspace_roster', { target_workspace_id: workspaceId }),
      canInvite
        ? client.from('workspace_invitations').select('id,email,role,invite_code,created_at').eq('workspace_id', workspaceId).eq('status', 'Pending').gt('expires_at', new Date().toISOString()).order('created_at', { ascending: false })
        : { data: [] }
    ]);
    if (roster.error || pending.error) throw new Error(roster.error?.message || pending.error.message);
    return {
      members: roster.data.map((member) => {
        const isYou = member.user_id === session.user.id;
        const name = isYou ? 'You' : member.email?.split('@')[0] || 'Team member';
        return { id: member.user_id, name, email: member.email || '', role: member.role, initials: name.slice(0, 2).toUpperCase() };
      }),
      invitations: pending.data.map((invite) => ({ id: invite.id, email: invite.email, role: invite.role, status: 'Pending', createdAt: new Date(invite.created_at).toLocaleDateString(), inviteUrl: invitationUrl(invite.invite_code) }))
    };
  }

  async function loadWorkspace() {
    requireClient(); requireSession();
    const membership = await resolveWorkspace();
    if (membership?.workspace_id) {
      const { data, error } = await client.from('workspace_documents').select('payload, updated_at').eq('workspace_id', membership.workspace_id).maybeSingle();
      if (error) throw new Error(error.message);
      const [team, schedules, notifications, financeReviews] = await Promise.all([loadTeam(), loadSchedules(), loadNotifications(), loadFinanceReviews()]);
      return {
        ...data?.payload, ...team,
        workspace: { id: membership.workspace_id, name: membership.workspaces.name, type: membership.workspaces.workspace_type, currentMemberId: session.user.id },
        schedules,
        notifications,
        financeReviews
      };
    }
    const { data, error } = await client.from('workspace_states').select('payload, updated_at').eq('user_id', session.user.id).maybeSingle();
    if (error) throw new Error(error.message);
    return data?.payload || null;
  }

  async function saveWorkspace(workspace) {
    requireClient(); requireSession();
    const membership = currentWorkspaceId ? { workspace_id: currentWorkspaceId } : await resolveWorkspace();
    if (membership?.workspace_id) {
      if (!['Owner', 'Manager'].includes(currentRole)) throw new Error('This workspace is read-only for your role.');
      if (workspace.workspace.id !== membership.workspace_id) throw new Error('Open the shared workspace before saving to it.');
      const payload = { ...workspace };
      for (const field of ['workspace', 'members', 'invitations', 'notifications', 'schedules', 'financeReviews']) delete payload[field];
      payload.invoices = workspace.invoices.map(({ demoReview, reviewerIds, approvalCount, ...invoice }) => ({
        ...invoice,
        status: demoReview ? (invoice.matchStatus === 'Matched' ? 'Needs approval' : 'Draft') : invoice.status
      }));
      const { error } = await client.from('workspace_documents').upsert({ workspace_id: membership.workspace_id, payload, updated_by: session.user.id, updated_at: new Date().toISOString() }, { onConflict: 'workspace_id' });
      if (error) throw new Error(error.message);
      await client.from('brand_profiles').upsert({ workspace_id: membership.workspace_id, profile: workspace.brandProfile || {}, updated_by: session.user.id, updated_at: new Date().toISOString() }, { onConflict: 'workspace_id' });
      current = { ...current, message: 'Shared workspace saved just now.' };
      return snapshot();
    }
    const { error } = await client.from('workspace_states').upsert({
      user_id: session.user.id,
      payload: workspace,
      updated_at: new Date().toISOString()
    }, { onConflict: 'user_id' });
    if (error) throw new Error(error.message);
    current = { ...current, message: 'Cloud workspace saved just now.' };
    return snapshot();
  }

  function scheduleView(row) {
    return { id: row.id, name: row.name, workflow: row.workflow, cadence: row.cadence, nextRunAt: row.next_run_at, lastRunAt: row.last_run_at, status: row.enabled ? 'Active' : 'Paused', notify: row.notify_members };
  }

  async function loadSchedules() {
    const { data, error } = await client.from('scheduled_jobs').select('id,name,workflow,cadence,next_run_at,last_run_at,enabled,notify_members').eq('workspace_id', currentWorkspaceId).order('created_at', { ascending: false });
    if (error) throw new Error(error.message);
    return data.map(scheduleView);
  }

  async function loadNotifications() {
    const { data, error } = await client.from('notifications').select('id,title,detail,destination,level,read_at,created_at').eq('workspace_id', currentWorkspaceId).order('created_at', { ascending: false }).limit(50);
    if (error) throw new Error(error.message);
    return data.map((item) => ({ id: item.id, title: item.title, detail: item.detail, page: item.destination, level: item.level, read: Boolean(item.read_at) }));
  }

  async function createSchedule(schedule) {
    const { data, error } = await client.from('scheduled_jobs').insert({
      workspace_id: currentWorkspaceId, client_id: schedule.id, name: schedule.name,
      workflow: schedule.workflow, cadence: schedule.cadence, notify_members: schedule.notify, created_by: session.user.id
    }).select().single();
    if (error) throw new Error(error.message);
    return scheduleView(data);
  }

  async function setScheduleEnabled(id, enabled) {
    const { data, error } = await client.from('scheduled_jobs').update({ enabled }).eq('workspace_id', currentWorkspaceId).eq('id', id).select().single();
    if (error) throw new Error(error.message);
    return scheduleView(data);
  }

  async function sendReminderNow(id) {
    const { data, error } = await client.rpc('wave_send_reminder_now', { target_job_id: id });
    if (error) throw new Error(error.message);
    return data;
  }

  async function bootstrapWorkspace(name, workspaceType = 'Growth workspace') {
    requireClient(); requireSession();
    window.clearTimeout(saveTimer);
    const { data, error } = await client.rpc('bootstrap_wave_workspace', { workspace_name: name, workspace_kind: workspaceType });
    if (error) throw new Error(error.message);
    selectWorkspace(data, 'Owner');
    return data;
  }

  function invitationUrl(code) {
    const url = new URL(window.location.pathname, window.location.origin);
    url.searchParams.set('invite', code);
    return url.href;
  }

  async function createInvitation(email, role) {
    requireClient(); requireSession(); if (!currentWorkspaceId) await resolveWorkspace();
    if (!currentWorkspaceId) throw new Error('Create or join a shared workspace before inviting members.');
    const { data, error } = await client.from('workspace_invitations').insert({ workspace_id: currentWorkspaceId, email: email.toLowerCase(), role, invited_by: session.user.id }).select('id, email, role, status, invite_code, created_at').single();
    if (error) throw new Error(error.message);
    return { ...data, inviteUrl: invitationUrl(data.invite_code) };
  }

  async function acceptInvitation(code) {
    requireClient(); requireSession();
    const { data, error } = await client.rpc('accept_wave_invitation', { code });
    if (error) throw new Error(error.message);
    window.clearTimeout(saveTimer);
    selectWorkspace(data, null);
    return loadWorkspace();
  }

  async function cancelInvitation(id) {
    requireClient(); requireSession();
    const { error } = await client.from('workspace_invitations').update({ status: 'Cancelled' }).eq('workspace_id', currentWorkspaceId).eq('id', id).eq('status', 'Pending').select('id').single();
    if (error) throw new Error('This invitation could not be cancelled. It may already have been accepted or cancelled.');
  }

  async function changeMemberRole(id, role) {
    requireClient(); requireSession();
    const { error } = await client.from('workspace_members').update({ role }).eq('workspace_id', currentWorkspaceId).eq('user_id', id).select('user_id').single();
    if (error) throw new Error(error.message);
  }

  async function updateWorkspace(name, type) {
    requireClient(); requireSession();
    const { error } = await client.from('workspaces').update({ name, workspace_type: type }).eq('id', currentWorkspaceId).select('id').single();
    if (error) throw new Error(error.message);
  }

  async function markNotificationsRead(ids) {
    requireClient(); requireSession();
    const cloudIds = ids.filter((id) => typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id));
    if (!cloudIds.length) return;
    const { error } = await client.from('notifications').update({ read_at: new Date().toISOString() }).in('id', cloudIds).eq('user_id', session.user.id);
    if (error) throw new Error(error.message);
  }

  async function init() {
    if (!configured) return { status: snapshot(), remote: null };
    try {
      const module = await import('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm');
      client = module.createClient(config.supabaseUrl, config.supabaseAnonKey, {
        auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
      });
      const { data, error } = await client.auth.getSession();
      if (error) throw error;
      setSession(data.session);
      client.auth.onAuthStateChange((_event, nextSession) => setSession(nextSession));
      const remote = session && !new URLSearchParams(window.location.search).has('invite') ? await loadWorkspace() : null;
      return { status: snapshot(), remote };
    } catch (error) {
      current = { mode: 'local', configured: true, authenticated: false, email: '', message: 'Cloud unavailable; local mode remains active.' };
      throw new Error(error.message || current.message);
    }
  }

  async function signIn(email, password) {
    requireClient();
    const { data, error } = await client.auth.signInWithPassword({ email, password });
    if (error) throw new Error(error.message);
    setSession(data.session);
    const remote = new URLSearchParams(window.location.search).has('invite') ? null : await loadWorkspace();
    return { status: snapshot(), remote, message: remote ? 'Signed in and loaded your cloud workspace.' : 'Signed in. Import this browser workspace to create your cloud copy.' };
  }

  async function signUp(email, password) {
    requireClient();
    const { data, error } = await client.auth.signUp({ email, password, options: { emailRedirectTo: window.location.origin + window.location.pathname + window.location.search } });
    if (error) throw new Error(error.message);
    setSession(data.session);
    return {
      status: snapshot(),
      remote: null,
      message: data.session ? 'Account created. You can now import this browser workspace.' : 'Account created. Check your email to confirm it, then sign in.'
    };
  }

  async function signOut() {
    if (client) {
      const { error } = await client.auth.signOut();
      if (error) throw new Error(error.message);
    }
    setSession(null);
    return snapshot();
  }

  async function loadFinanceReviews() {
    const { data, error } = await client.from('finance_reviews').select('invoice_id,evidence,reviewer_ids,paid_at').eq('workspace_id', currentWorkspaceId);
    if (error?.code === 'PGRST205' || error?.code === '42P01') return null;
    if (error) throw new Error(error.message);
    return data;
  }

  async function reviewInvoice(id, evidence, recordPayment) {
    requireClient(); requireSession();
    const { data, error } = await client.rpc('wave_review_invoice', {
      target_workspace: currentWorkspaceId, target_invoice: id,
      expected_evidence: evidence, record_payment: recordPayment
    });
    if (error) throw new Error(error.code === 'PGRST202' ? 'Finance approvals are waiting for the database update.' : error.message);
    return Array.isArray(data) ? data[0] : data;
  }

  function scheduleSave(workspace) {
    if (!current.authenticated) return;
    if (currentWorkspaceId && (!['Owner', 'Manager'].includes(currentRole) || workspace.workspace.id !== currentWorkspaceId)) return;
    window.clearTimeout(saveTimer);
    const copy = JSON.parse(JSON.stringify(workspace));
    saveTimer = window.setTimeout(() => saveWorkspace(copy).catch((error) => console.warn('Wave cloud autosave failed.', error)), 900);
  }

  window.WaveCloud = { init, signIn, signUp, signOut, loadWorkspace, saveWorkspace, bootstrapWorkspace, createInvitation, acceptInvitation, cancelInvitation, changeMemberRole, updateWorkspace, createSchedule, setScheduleEnabled, sendReminderNow, loadSchedules, loadNotifications, markNotificationsRead, reviewInvoice, scheduleSave, status: snapshot, workspaceId: () => currentWorkspaceId, workspaceRole: () => currentRole, accessToken: () => session?.access_token || '' };
})();
