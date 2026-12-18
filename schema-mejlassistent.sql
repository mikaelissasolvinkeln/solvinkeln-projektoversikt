-- ---------------------------------------------------------------------------
-- VD-assistent för mejl, steg 1: läsa Outlook och visa förslag i appen.
--
-- Kör hela filen EN gång i Supabase Dashboard -> SQL Editor.
-- Filen skapar sju NYA tabeller. Den rör inga befintliga tabeller och ingen
-- befintlig data. Det går bra att köra den igen, den skriver inte över något.
--
-- Vem som kommer åt vad:
--   * Varje rad hör till en användare. Reglerna nedan släpper bara fram
--     rader där user_id är den inloggade användaren.
--   * Ingen kan lägga till sig själv. Bara den som har en rad i mejl_konto
--     kan använda assistenten, och den raden lägger du in själv sist i filen.
--   * mejl_hemligt (nyckeln till Outlook) kan inte läsas från appen alls,
--     bara av serverfunktionen.
--   * I steg 1 finns ingen möjlighet att skicka mejl, varken här eller i
--     serverfunktionen.
-- ---------------------------------------------------------------------------

-- 1. Konto: en rad per användare som får använda assistenten.
create table if not exists public.mejl_konto (
  user_id uuid primary key references auth.users(id) on delete cascade,
  aktiv boolean not null default true,
  kopplad boolean not null default false,
  outlook_adress text,
  senast_synk timestamptz,
  senast_fel text,
  skapad timestamptz not null default now()
);
alter table public.mejl_konto enable row level security;
revoke all on public.mejl_konto from anon, authenticated;
grant select on public.mejl_konto to authenticated;
grant all on public.mejl_konto to service_role;
drop policy if exists "mejl_konto las egen" on public.mejl_konto;
create policy "mejl_konto las egen" on public.mejl_konto
  for select to authenticated using (auth.uid() = user_id);

-- 2. Hemligt: krypterad nyckel till Outlook. Inga regler för appen = ingen åtkomst från appen.
create table if not exists public.mejl_hemligt (
  user_id uuid primary key references auth.users(id) on delete cascade,
  refresh_token text not null,
  uppdaterad timestamptz not null default now()
);
alter table public.mejl_hemligt enable row level security;
revoke all on public.mejl_hemligt from anon, authenticated;
grant all on public.mejl_hemligt to service_role;

-- 3. Meddelanden: mejl som lästs från Outlook, både inkomna och skickade.
create table if not exists public.mejl_meddelande (
  user_id uuid not null references auth.users(id) on delete cascade,
  id text not null,
  trad_id text not null,
  mapp text not null check (mapp in ('in', 'ut')),
  fran_namn text,
  fran_adress text,
  till text,
  kopia text,
  amne text,
  text_innehall text,
  tidpunkt timestamptz not null,
  bilagor jsonb not null default '[]'::jsonb,
  webblank text,
  primary key (user_id, id)
);
create index if not exists mejl_meddelande_trad on public.mejl_meddelande (user_id, trad_id, tidpunkt);
create index if not exists mejl_meddelande_tid on public.mejl_meddelande (user_id, tidpunkt desc);
alter table public.mejl_meddelande enable row level security;
revoke all on public.mejl_meddelande from anon, authenticated;
grant select on public.mejl_meddelande to authenticated;
grant all on public.mejl_meddelande to service_role;
drop policy if exists "mejl_meddelande las egna" on public.mejl_meddelande;
create policy "mejl_meddelande las egna" on public.mejl_meddelande
  for select to authenticated using (auth.uid() = user_id);

-- 4. Ärenden: ett per mejltråd, med sammanfattning och förslag till svar.
create table if not exists public.mejl_arende (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  trad_id text not null,
  status text not null check (status in ('godkanna', 'beslut', 'pausad', 'vantar', 'besvarat', 'info', 'klar')),
  motpart_namn text,
  motpart_adress text,
  amne text,
  projekt text,
  bradskande boolean not null default false,
  frist text,
  sammanfattning text,
  forberett jsonb not null default '[]'::jsonb,
  till text,
  kopia text,
  svarsamne text,
  utkast text,
  forslag text,
  beslut jsonb,
  atgarder jsonb not null default '[]'::jsonb,
  webblank text,
  senaste_in timestamptz,
  senaste_ut timestamptz,
  senaste_tid timestamptz not null,
  analyserad_tid timestamptz,
  klar_text text,
  klar_tid timestamptz,
  skapad timestamptz not null default now(),
  unique (user_id, trad_id)
);
-- forslag är assistentens ursprungliga text. Appen kan inte ändra den. Den jämförs med det du faktiskt skickar.
alter table public.mejl_arende add column if not exists forslag text;
create index if not exists mejl_arende_tid on public.mejl_arende (user_id, senaste_tid desc);
alter table public.mejl_arende enable row level security;
revoke all on public.mejl_arende from anon, authenticated;
grant select on public.mejl_arende to authenticated;
-- Appen får bara ändra det du själv ändrar: status, svarstext, valt beslut och avslut.
grant update (status, utkast, beslut, klar_text, klar_tid) on public.mejl_arende to authenticated;
grant all on public.mejl_arende to service_role;
drop policy if exists "mejl_arende las egna" on public.mejl_arende;
create policy "mejl_arende las egna" on public.mejl_arende
  for select to authenticated using (auth.uid() = user_id);
drop policy if exists "mejl_arende andra egna" on public.mejl_arende;
create policy "mejl_arende andra egna" on public.mejl_arende
  for update to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id);

-- 5. Uppgifter: saker du ska göra, hämtade ur mejlen.
create table if not exists public.mejl_uppgift (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  trad_id text,
  text text not null,
  frist text,
  kalla text,
  klar boolean not null default false,
  klar_tid timestamptz,
  skapad timestamptz not null default now()
);
create index if not exists mejl_uppgift_anv on public.mejl_uppgift (user_id, klar, skapad desc);
alter table public.mejl_uppgift enable row level security;
revoke all on public.mejl_uppgift from anon, authenticated;
grant select on public.mejl_uppgift to authenticated;
grant update (klar, klar_tid) on public.mejl_uppgift to authenticated;
grant all on public.mejl_uppgift to service_role;
drop policy if exists "mejl_uppgift las egna" on public.mejl_uppgift;
create policy "mejl_uppgift las egna" on public.mejl_uppgift
  for select to authenticated using (auth.uid() = user_id);
drop policy if exists "mejl_uppgift andra egna" on public.mejl_uppgift;
create policy "mejl_uppgift andra egna" on public.mejl_uppgift
  for update to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id);

-- 6. Logg: vad som hänt med varje ärende. Går bara att lägga till, inte ändra eller ta bort.
create table if not exists public.mejl_logg (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  trad_id text,
  vad text not null,
  tid timestamptz not null default now()
);
create index if not exists mejl_logg_anv on public.mejl_logg (user_id, tid desc);
alter table public.mejl_logg enable row level security;
revoke all on public.mejl_logg from anon, authenticated;
grant select, insert on public.mejl_logg to authenticated;
grant all on public.mejl_logg to service_role;
drop policy if exists "mejl_logg las egna" on public.mejl_logg;
create policy "mejl_logg las egna" on public.mejl_logg
  for select to authenticated using (auth.uid() = user_id);
drop policy if exists "mejl_logg skriv egna" on public.mejl_logg;
create policy "mejl_logg skriv egna" on public.mejl_logg
  for insert to authenticated with check (auth.uid() = user_id);

-- 7. Minne: det assistenten lär sig om hur du vill ha det.
--    regel    = något du själv har skrivit in i appen, till exempel "Svara kort till banken".
--    rattning = assistentens förslag och det du i stället skickade från Outlook. Sparas av serverfunktionen.
--    Appen kan lägga till och ta bort regler. Rättningar kan appen bara läsa och ta bort.
create table if not exists public.mejl_minne (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  typ text not null check (typ in ('regel', 'rattning')),
  text text check (char_length(text) <= 500),
  forslag text,
  slutligt text,
  trad_id text,
  skapad timestamptz not null default now()
);
create index if not exists mejl_minne_anv on public.mejl_minne (user_id, skapad desc);
alter table public.mejl_minne enable row level security;
revoke all on public.mejl_minne from anon, authenticated;
grant select, delete on public.mejl_minne to authenticated;
grant insert (user_id, typ, text) on public.mejl_minne to authenticated;
grant all on public.mejl_minne to service_role;
drop policy if exists "mejl_minne las egna" on public.mejl_minne;
create policy "mejl_minne las egna" on public.mejl_minne
  for select to authenticated using (auth.uid() = user_id);
drop policy if exists "mejl_minne skriv egna regler" on public.mejl_minne;
create policy "mejl_minne skriv egna regler" on public.mejl_minne
  for insert to authenticated with check (auth.uid() = user_id and typ = 'regel');
drop policy if exists "mejl_minne ta bort egna" on public.mejl_minne;
create policy "mejl_minne ta bort egna" on public.mejl_minne
  for delete to authenticated using (auth.uid() = user_id);

-- ---------------------------------------------------------------------------
-- SIST: ge ditt eget konto tillgång. Kör raden nedan SEPARAT efter att du bytt
-- DIN-EPOST mot adressen du loggar in i appen med. Utan den raden ser ingen
-- assistenten. Skriv inte in adressen i den här filen, den ligger publikt.
--
--   insert into public.mejl_konto (user_id)
--   select id from auth.users where lower(email) = lower('DIN-EPOST')
--   on conflict (user_id) do nothing;
--
-- Stänga av assistenten helt, om det skulle behövas:
--   update public.mejl_konto set aktiv = false;
-- ---------------------------------------------------------------------------
