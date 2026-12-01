-- Tables and access rules for MF Mailboxes
-- Run once in Supabase: SQL Editor -> New query -> paste everything -> Run.
-- Run this BEFORE spam-protection.sql.

begin;

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

create table if not exists public.people (
  id uuid primary key default gen_random_uuid(),
  name text not null unique
);

create table if not exists public.messages (
  id uuid primary key default gen_random_uuid(),
  person_id uuid not null references public.people (id) on delete cascade,
  text text not null check (char_length(text) <= 1500), -- 200-word limit: note-length.sql
  from_name text,
  tone text not null default 'cream'
    check (tone in ('cream', 'red', 'green', 'gold', 'blue')),
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- Row level security: anyone can read both tables and add notes.
-- Nobody can change or delete anything (there are no update/delete policies).
-- ---------------------------------------------------------------------------

alter table public.people enable row level security;
alter table public.messages enable row level security;

drop policy if exists "Anyone can read people" on public.people;
create policy "Anyone can read people"
  on public.people for select
  to anon, authenticated
  using (true);

drop policy if exists "Anyone can read messages" on public.messages;
create policy "Anyone can read messages"
  on public.messages for select
  to anon, authenticated
  using (true);

drop policy if exists "Anyone can write messages" on public.messages;
create policy "Anyone can write messages"
  on public.messages for insert
  to anon, authenticated
  with check (true);

-- Extra lock: the website may only fill in these four columns when adding a note.
-- (So nobody can fake the date or choose their own id.)
revoke all on public.people, public.messages from anon, authenticated;
grant select on public.people to anon, authenticated;
grant select on public.messages to anon, authenticated;
grant insert (person_id, text, from_name, tone) on public.messages to anon, authenticated;

-- ---------------------------------------------------------------------------
-- Names (edit this list as you like; existing names are skipped)
-- ---------------------------------------------------------------------------

insert into public.people (name) values
  ('Ace'), ('Anabel'), ('Anderson'), ('Argo'), ('Aubrey'), ('C'), ('Colin'),
  ('Daniel'), ('Danny'), ('Elias'), ('Elin'), ('Idil'), ('Ioana'), ('Ivy'),
  ('Jack'), ('Jay'), ('Katie'), ('Krystal'), ('Maram'), ('Michael'), ('Nisha'),
  ('Poly'), ('Potato'), ('Rafia'), ('Raul'), ('Richard'), ('Rolo'), ('Ry'),
  ('Saif'), ('Sara'), ('Shelley'), ('Thay'), ('Yasmin'), ('Yukee'), ('Zilla')
on conflict (name) do nothing;

commit;
