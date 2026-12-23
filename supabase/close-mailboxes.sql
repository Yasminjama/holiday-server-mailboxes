-- Close the mailboxes: nobody can add notes or replies to a person's mailbox any more.
-- "Up the Chimney" (notes without a mailbox) stays open. Reading is not affected.
-- Run in Supabase: SQL Editor -> New query -> paste everything -> Run.
-- Existing notes are NOT changed or deleted.
--
-- Why this works: the website may only add a row if person_id is empty (= a chimney note).
-- Replies get their mailbox from the note they answer, so replies in mailboxes are closed too.

begin;

drop policy if exists "Anyone can write messages" on public.messages;
create policy "Anyone can write messages"
  on public.messages for insert
  to anon, authenticated
  with check (person_id is null);

commit;

-- ---------------------------------------------------------------------------
-- REOPEN (run this on its own to allow notes in mailboxes again):
-- ---------------------------------------------------------------------------
-- begin;
-- drop policy if exists "Anyone can write messages" on public.messages;
-- create policy "Anyone can write messages"
--   on public.messages for insert
--   to anon, authenticated
--   with check (true);
-- commit;
