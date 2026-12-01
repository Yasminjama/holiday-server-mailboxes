-- "Up the Chimney": notes for no one in particular, readable by everyone
-- Run once in Supabase: SQL Editor -> New query -> paste everything -> Run.
-- Run this AFTER schema.sql, spam-protection.sql, replies.sql and note-length.sql. Safe to run again.

begin;

-- 1. A note without a mailbox (person_id empty) is a chimney note.
alter table public.messages alter column person_id drop not null;

-- Makes loading the chimney fast.
create index if not exists messages_chimney_idx
  on public.messages (created_at desc)
  where person_id is null;

-- 2. Spam check, updated: the duplicate check also works for chimney notes
--    ("is not distinct from" treats two empty person_ids as the same place).
--    Everything else is unchanged (5 per minute, 30 per hour per visitor).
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
    where m.person_id is not distinct from new.person_id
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
-- UNDO (deletes ALL chimney notes). Do not run together with the code above.
-- ---------------------------------------------------------------------------
-- delete from public.messages where person_id is null;
-- alter table public.messages alter column person_id set not null;
