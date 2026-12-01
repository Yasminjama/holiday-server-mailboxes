-- Replies (threads) for MF Mailboxes
-- Run once in Supabase: SQL Editor -> New query -> paste everything -> Run.
-- Run this AFTER schema.sql and spam-protection.sql. Safe to run again.
-- NOTE: chimney.sql updates the spam check again. If you run this file later, run chimney.sql afterwards too.

begin;

-- ---------------------------------------------------------------------------
-- 1. New column: which note a reply belongs to (empty = a normal note)
-- ---------------------------------------------------------------------------

alter table public.messages
  add column if not exists parent_id uuid references public.messages (id) on delete cascade;

create index if not exists messages_parent_idx
  on public.messages (parent_id)
  where parent_id is not null;

-- Replies are short: at most 200 characters.
alter table public.messages drop constraint if exists messages_reply_length;
alter table public.messages
  add constraint messages_reply_length
  check (parent_id is null or char_length(text) <= 200);

-- The website may now also fill in parent_id (still nothing else).
grant insert (parent_id) on public.messages to anon, authenticated;

-- ---------------------------------------------------------------------------
-- 2. Rules for replies (runs before every new row is saved)
-- ---------------------------------------------------------------------------

create or replace function private.check_reply()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_parent_person uuid;
  v_parent_parent uuid;
begin
  if new.parent_id is null then
    return new;
  end if;

  select m.person_id, m.parent_id
    into v_parent_person, v_parent_parent
    from public.messages m
    where m.id = new.parent_id;

  if not found then
    raise exception 'reply_parent_missing: the note you replied to does not exist';
  end if;

  -- Only one level: you can reply to a note, not to a reply.
  if v_parent_parent is not null then
    raise exception 'reply_too_deep: you can only reply to a note';
  end if;

  -- A reply always lives in the same mailbox as its note.
  new.person_id := v_parent_person;
  new.tone := 'cream';
  return new;
end;
$$;

revoke all on function private.check_reply() from public, anon, authenticated;

-- Triggers run in alphabetical order: messages_reply_check runs before messages_spam_check.
drop trigger if exists messages_reply_check on public.messages;
create trigger messages_reply_check
  before insert on public.messages
  for each row execute function private.check_reply();

-- ---------------------------------------------------------------------------
-- 3. Spam check, updated: a duplicate is now "same text, same mailbox AND same thread",
--    so "thanks" under two different notes is allowed. Everything else is unchanged.
-- ---------------------------------------------------------------------------

create or replace function private.check_message_spam()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  headers json;
  client_ip text;
  v_ip_hash text;
  per_minute int;
  per_hour int;
begin
  if exists (
    select 1
    from public.messages m
    where m.person_id = new.person_id
      and m.parent_id is not distinct from new.parent_id
      and lower(btrim(m.text)) = lower(btrim(new.text))
      and m.created_at > now() - interval '10 minutes'
  ) then
    raise exception 'duplicate_note: this note was already sent to this mailbox';
  end if;

  headers := coalesce(nullif(current_setting('request.headers', true), ''), '{}')::json;
  client_ip := btrim(split_part(
    coalesce(headers ->> 'cf-connecting-ip', headers ->> 'x-forwarded-for', 'unknown'),
    ',', 1
  ));

  select encode(sha256(convert_to(client_ip || s.salt, 'UTF8')), 'hex')
    into v_ip_hash
    from private.rate_limit_salt s;

  perform pg_advisory_xact_lock(hashtext(v_ip_hash));

  delete from private.message_rate_log
  where created_at < now() - interval '1 hour';

  select
    count(*) filter (where l.created_at > now() - interval '1 minute'),
    count(*)
  into per_minute, per_hour
  from private.message_rate_log l
  where l.ip_hash = v_ip_hash;

  if per_minute >= 5 then
    raise exception 'rate_limited: max 5 notes per minute';
  end if;

  if per_hour >= 30 then
    raise exception 'rate_limited: max 30 notes per hour';
  end if;

  insert into private.message_rate_log (ip_hash) values (v_ip_hash);
  return new;
end;
$$;

revoke all on function private.check_message_spam() from public, anon, authenticated;

commit;

-- ---------------------------------------------------------------------------
-- UNDO (removes replies completely, INCLUDING all saved replies). Do not run together with the code above.
-- ---------------------------------------------------------------------------
-- drop trigger if exists messages_reply_check on public.messages;
-- drop function if exists private.check_reply();
-- delete from public.messages where parent_id is not null;
-- alter table public.messages drop constraint if exists messages_reply_length;
-- alter table public.messages drop column if exists parent_id;
-- Then run spam-protection.sql again to restore the original spam check.
