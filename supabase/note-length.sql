-- Longer notes for MF Mailboxes: max 200 words per note (instead of 300 characters)
-- Run once in Supabase: SQL Editor -> New query -> paste everything -> Run.
-- Run this AFTER schema.sql, spam-protection.sql and replies.sql. Safe to run again.

begin;

-- 1. Remove the old 300-character rules (whatever name Postgres gave them).
do $$
declare
  c record;
begin
  for c in
    select con.conname
    from pg_constraint con
    where con.conrelid = 'public.messages'::regclass
      and con.contype = 'c'
      and pg_get_constraintdef(con.oid) like '%300%'
  loop
    execute format('alter table public.messages drop constraint %I', c.conname);
  end loop;
end;
$$;

-- 2. Text must not be blank, and at most 1500 characters (a safety cap, 200 words fit easily).
alter table public.messages drop constraint if exists messages_text_not_blank;
alter table public.messages
  add constraint messages_text_not_blank
  check (char_length(btrim(text)) between 1 and 1500) not valid;

-- 3. At most 200 words per note. (Replies keep their own 200-character rule from replies.sql.)
alter table public.messages drop constraint if exists messages_text_max_words;
alter table public.messages
  add constraint messages_text_max_words
  check (coalesce(array_length(regexp_split_to_array(btrim(text), '\s+'), 1), 0) <= 200) not valid;

commit;

-- Check (optional, run separately): lists the rules on the messages table.
-- select conname, pg_get_constraintdef(oid) from pg_constraint
-- where conrelid = 'public.messages'::regclass and contype = 'c';
