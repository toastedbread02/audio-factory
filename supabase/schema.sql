-- ==========================================================================
-- AUDIO FACTORY — server-side security
--
-- Run in Supabase → SQL Editor. Safe to run again: every policy is dropped and
-- recreated, columns are added only if missing, and the table grants are set
-- explicitly. Run it again if a request is refused with 42501 — see the grants
-- section below.
--
-- Two identities exist:
--   * a moderator — an email account listed in public.moderators;
--   * a listener  — an anonymous Supabase user created silently by the send
--                   page. It can read only its own submissions and the takes
--                   made from them.
--
-- Enable anonymous sign-ins first: Authentication → Sign In / Providers →
-- Anonymous sign-ins. Replace the moderator email below, then create that user
-- under Authentication → Users. Keep public sign-ups off.
-- ==========================================================================

-- ---------------------------------------------------------------- moderators

create table if not exists public.moderators (
  email text primary key check (email = lower(email)),
  added_at timestamptz not null default now()
);

alter table public.moderators enable row level security;

-- Deliberately no policies: not reachable through the API, only from SQL.

insert into public.moderators (email)
values ('dominikkoba22@gmail.com')
on conflict (email) do nothing;

create or replace function public.is_moderator()
returns boolean
language sql
stable
security definer
set search_path = public, auth
as $$
  select exists (
    select 1
    from public.moderators m
    where m.email = lower(coalesce(auth.jwt() ->> 'email', ''))
  );
$$;

revoke all on function public.is_moderator() from public, anon;
grant execute on function public.is_moderator() to authenticated;

-- --------------------------------------------------------------- submissions

create table if not exists public.submissions (
  id text primary key,
  created_at timestamptz not null default now(),
  listener uuid default auth.uid(),
  name text not null,
  mime text,
  bytes bigint,
  duration numeric,
  storage_path text not null,
  status text not null default 'queued'
    check (status in ('queued', 'recording', 'done'))
);

-- Upgrade path from the first version of this schema.
alter table public.submissions add column if not exists listener uuid;
alter table public.submissions alter column listener set default auth.uid();

create index if not exists submissions_created_at_idx
  on public.submissions (created_at desc);

alter table public.submissions enable row level security;

drop policy if exists "anyone may queue a sound" on public.submissions;
drop policy if exists "listeners queue their own sound" on public.submissions;
drop policy if exists "moderators read the queue" on public.submissions;
drop policy if exists "moderators move a request along" on public.submissions;
drop policy if exists "moderators remove a request" on public.submissions;
drop policy if exists "listeners read their own submissions" on public.submissions;

-- The send page holds a silent anonymous session before it uploads, so the row
-- is owned by that guest. Without a session the insert is refused outright.
create policy "listeners queue their own sound"
on public.submissions for insert to authenticated
with check (
  listener = auth.uid()
  and status = 'queued'
  and storage_path like ('inbox/' || auth.uid()::text || '/%')
  and length(storage_path) < 300
  and length(name) <= 200
);

create policy "moderators read the queue"
on public.submissions for select to authenticated
using (public.is_moderator());

create policy "moderators move a request along"
on public.submissions for update to authenticated
using (public.is_moderator())
with check (public.is_moderator());

create policy "moderators remove a request"
on public.submissions for delete to authenticated
using (public.is_moderator());

-- A listener sees only their own rows: the request ID, its status and the time.
-- It never returns anyone else's row, even if they guess an ID.
create policy "listeners read their own submissions"
on public.submissions for select to authenticated
using (listener = auth.uid());

-- --------------------------------------------------------------------- takes

create table if not exists public.takes (
  id text primary key,
  created_at timestamptz not null default now(),
  moderator uuid not null default auth.uid(),
  source_id text references public.submissions (id) on delete set null,
  source_name text not null,
  duration numeric,
  format text,
  bytes bigint,
  storage_path text not null,
  published boolean not null default false
);

alter table public.takes add column if not exists published boolean not null default false;
alter table public.takes alter column published set default false;

create index if not exists takes_created_at_idx
  on public.takes (created_at desc);
create index if not exists takes_source_id_idx
  on public.takes (source_id);

alter table public.takes enable row level security;

drop policy if exists "moderators read their own takes" on public.takes;
drop policy if exists "moderators create their own takes" on public.takes;
drop policy if exists "moderators delete their own takes" on public.takes;
drop policy if exists "listeners read the take for their sound" on public.takes;

create policy "moderators read their own takes"
on public.takes for select to authenticated
using (public.is_moderator() and moderator = auth.uid());

create policy "moderators create their own takes"
on public.takes for insert to authenticated
with check (public.is_moderator() and moderator = auth.uid());

drop policy if exists "moderators send their own take back" on public.takes;

-- Sending it back is one UPDATE: only the moderator who made the take can
-- publish it, and a take starts unpublished. Until this runs, the listener's
-- half of this file returns nothing for that take.
create policy "moderators send their own take back"
on public.takes for update to authenticated
using (public.is_moderator() and moderator = auth.uid())
with check (public.is_moderator() and moderator = auth.uid());

create policy "moderators delete their own takes"
on public.takes for delete to authenticated
using (public.is_moderator() and moderator = auth.uid());

-- The listener's half of the result: a published take, but only for a
-- submission this guest owns. A second guest sees nothing.
create policy "listeners read the take for their sound"
on public.takes for select to authenticated
using (
  published
  and source_id is not null
  and exists (
    select 1
    from public.submissions s
    where s.id = public.takes.source_id
      and s.listener = auth.uid()
  )
);

-- ------------------------------------------------------------ table grants
--
-- Row-level security decides which rows a role may touch; a GRANT decides
-- whether the role may touch the table at all. A project does not always hand
-- new tables to the API roles, and without these the API answers "permission
-- denied for table …" (42501) before any policy runs. These grants open the
-- door only: every policy above still decides each row. The visitor role
-- (anon) keeps nothing, because a listener always holds a guest session.

grant select, insert, update, delete on public.submissions to authenticated;
grant select, insert, delete on public.takes to authenticated;
revoke all on public.submissions, public.takes, public.moderators from anon;

-- ------------------------------------------------------- take file for owner

create or replace function public.listener_may_read_take(object_name text)
returns boolean
language sql
stable
security definer
set search_path = public, auth
as $$
  select exists (
    select 1
    from public.takes t
    join public.submissions s on s.id = t.source_id
    where t.storage_path = object_name
      and t.published
      and s.listener = auth.uid()
  );
$$;

revoke all on function public.listener_may_read_take(text) from public, anon;
grant execute on function public.listener_may_read_take(text) to authenticated;

-- ------------------------------------------------------------------- storage

insert into storage.buckets (id, name, public, file_size_limit)
values ('submissions', 'submissions', false, 52428800)
on conflict (id) do nothing;

insert into storage.buckets (id, name, public, file_size_limit)
values ('takes', 'takes', false, 52428800)
on conflict (id) do nothing;

drop policy if exists "anyone may drop a sound into the inbox" on storage.objects;
drop policy if exists "listeners upload their own inbox" on storage.objects;
drop policy if exists "moderators read the inbox" on storage.objects;
drop policy if exists "moderators clear the inbox" on storage.objects;
drop policy if exists "moderators write only their own takes" on storage.objects;
drop policy if exists "moderators read only their own takes" on storage.objects;
drop policy if exists "moderators delete only their own takes" on storage.objects;
drop policy if exists "listeners read their finished take" on storage.objects;

-- inbox/<guest-uid>/<ticket>.<ext> — a guest writes only into its own folder,
-- and cannot read the bucket back at all.
create policy "listeners upload their own inbox"
on storage.objects for insert to authenticated
with check (
  bucket_id = 'submissions'
  and (storage.foldername(name))[1] = 'inbox'
  and (storage.foldername(name))[2] = auth.uid()::text
  and length(name) < 300
);

create policy "moderators read the inbox"
on storage.objects for select to authenticated
using (bucket_id = 'submissions' and public.is_moderator());

create policy "moderators clear the inbox"
on storage.objects for delete to authenticated
using (bucket_id = 'submissions' and public.is_moderator());

create policy "moderators write only their own takes"
on storage.objects for insert to authenticated
with check (
  bucket_id = 'takes'
  and (storage.foldername(name))[1] = auth.uid()::text
  and public.is_moderator()
);

create policy "moderators read only their own takes"
on storage.objects for select to authenticated
using (
  bucket_id = 'takes'
  and (storage.foldername(name))[1] = auth.uid()::text
  and public.is_moderator()
);

create policy "moderators delete only their own takes"
on storage.objects for delete to authenticated
using (
  bucket_id = 'takes'
  and (storage.foldername(name))[1] = auth.uid()::text
  and public.is_moderator()
);

-- The finished take is playable by the listener who sent that sound, and by
-- nobody else.
create policy "listeners read their finished take"
on storage.objects for select to authenticated
using (bucket_id = 'takes' and public.listener_may_read_take(name));
