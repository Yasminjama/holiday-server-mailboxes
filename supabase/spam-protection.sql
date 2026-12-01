-- Spam protection for MF Mailboxes (options A + C)
-- Run once in Supabase: SQL Editor -> New query -> paste everything -> Run.
-- Safe to run again: it replaces its own rules instead of duplicating them.
-- NOTE: replies.sql and chimney.sql update the spam check. If you run this file again later,
-- run replies.sql and then chimney.sql again afterwards too.

begin;

-- ---------------------------------------------------------------------------
-- C. Content rules
-- ---------------------------------------------------------------------------

-- Text must contain something other than spaces, and be at most 1500 characters
-- (the real limit is 200 words, see note-length.sql).
-- "not valid" = only new notes are checked, existing notes are left alone.
alter table public.messages drop constraint if exists messages_text_not_blank;
alter table public.messages
  add constraint messages_text_not_blank
  check (char_length(btrim(text)) between 1 and 1500) not valid;

-- "From" name: at most 40 characters (same as the form).
alter table public.messages drop constraint if exists messages_from_name_length;
alter table public.messages
  add constraint messages_from_name_length
  check (from_name is null or char_length(from_name) <= 40) not valid;

-- Makes the duplicate check and "notes for one person" fast.
create index if not exists messages_person_created_idx
  on public.messages (person_id, created_at desc);

-- ---------------------------------------------------------------------------
-- A. Per-visitor limit: 5 notes per minute, 30 per hour (per IP address)
-- ---------------------------------------------------------------------------

-- A private area that the website (anon key) cannot read or write.
create schema if not exists private;
revoke all on schema private from public, anon, authenticated;

-- A random secret mixed into the hash, so stored values cannot be turned back into IPs.
create table if not exists private.rate_limit_salt (
  id boolean primary key default true check (id),
  salt text not null default gen_random_uuid()::text
);
insert into private.rate_limit_salt default values on conflict do nothing;

-- Log of recent notes per (hashed) IP. Rows older than 1 hour are deleted automatically.
create table if not exists private.message_rate_log (
  ip_hash text not null,
  created_at timestamptz not null default now()
);
create index if not exists message_rate_log_ip_time_idx
  on private.message_rate_log (ip_hash, created_at);

revoke all on all tables in schema private from public, anon, authenticated;

-- The check that runs before every new note is saved.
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
  -- C: the same text to the same mailbox within 10 minutes is rejected.
  if exists (
    select 1
    from public.messages m
    where m.person_id = new.person_id
      and lower(btrim(m.text)) = lower(btrim(new.text))
      and m.created_at > now() - interval '10 minutes'
  ) then
    raise exception 'duplicate_note: this note was already sent to this mailbox';
  end if;

  -- A: find the visitor's IP from the request and hash it with the secret salt.
  headers := coalesce(nullif(current_setting('request.headers', true), ''), '{}')::json;
  client_ip := btrim(split_part(
    coalesce(headers ->> 'cf-connecting-ip', headers ->> 'x-forwarded-for', 'unknown'),
    ',', 1
  ));

  select encode(sha256(convert_to(client_ip || s.salt, 'UTF8')), 'hex')
    into v_ip_hash
    from private.rate_limit_salt s;

  -- Handle notes from the same visitor one at a time, so fast double clicks are counted correctly.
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

drop trigger if exists messages_spam_check on public.messages;
create trigger messages_spam_check
  before insert on public.messages
  for each row execute function private.check_message_spam();

commit;

-- ---------------------------------------------------------------------------
-- UNDO (only if you want to remove everything above). Do not run together with the code above.
-- ---------------------------------------------------------------------------
-- drop trigger if exists messages_spam_check on public.messages;
-- drop function if exists private.check_message_spam();
-- drop table if exists private.message_rate_log, private.rate_limit_salt;
-- alter table public.messages
--   drop constraint if exists messages_text_not_blank,
--   drop constraint if exists messages_from_name_length;
