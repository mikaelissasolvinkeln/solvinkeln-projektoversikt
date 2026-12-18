# Assistenten för mejl, steg 1

Steg 1 läser Outlook och visar förslag i appen. Inget kan skickas, varken från appen eller från servern.
Assistenten syns bara för den som har en egen rad i tabellen `mejl_konto`.

## Så slår du på den

Gör stegen i den här ordningen.

### 1. Databasen

1. Öppna Supabase, SQL Editor.
2. Klistra in hela `schema-mejlassistent.sql` och kör den. Den skapar sju nya tabeller och rör inget annat.
3. Kör sedan raden som står sist i filen, med din egen inloggningsadress i stället för `DIN-EPOST`.

### 2. Microsoft

Den som sköter Microsoft 365 gör detta i Microsoft Entra, App registrations, New registration.

1. Namn: valfritt, till exempel Solvinkeln assistent. Kontotyp: bara den egna organisationen.
2. Redirect URI, typ Web: `https://nntrsltognfkfsmmvbss.supabase.co/functions/v1/mejl-assistent`
3. API permissions, Microsoft Graph, Delegated: `Mail.Read`, `offline_access`, `User.Read`. Inget annat.
4. Certificates and secrets: skapa en client secret och kopiera värdet direkt.
5. Från sidan Overview behövs Directory (tenant) ID och Application (client) ID.

### 3. Secrets i Supabase

Edge Functions, Secrets. Lägg in:

| Namn | Värde |
| --- | --- |
| `MS_TENANT_ID` | Directory (tenant) ID |
| `MS_CLIENT_ID` | Application (client) ID |
| `MS_CLIENT_SECRET` | värdet på client secret |
| `MEJL_HEMLIG_NYCKEL` | en egen slumptext på minst 32 tecken |

`ANTHROPIC_API_KEY` finns redan.

### 4. Funktionen

1. Edge Functions, Deploy a new function, Via Editor.
2. Namn: exakt `mejl-assistent`.
3. Klistra in hela `supabase-functions/mejl-assistent/index.ts`.
4. Stäng av Verify JWT. Funktionen kontrollerar inloggningen själv.

### 5. Koppla Outlook

Logga in i appen. Assistent ligger överst i menyn. Tryck Koppla Outlook och logga in hos Microsoft.
Första läsningen går sju dagar bakåt.

## Stänga av

- Koppla från i appen: Assistent, Historik, Koppla från. Då tas nyckeln till Outlook bort.
- Stänga av helt: kör `update public.mejl_konto set aktiv = false;` i SQL Editor.

## Vad som sparas

- Mejlens text sparas i 90 dagar. Bilagor sparas inte, bara filnamnen.
- Nyckeln till Outlook sparas krypterad och kan inte läsas från appen.
- Dina regler sparas tills du tar bort dem.
- När du skickar något annat än förslaget sparas båda texterna i ett år. Assistenten använder dem för att skriva mer som du.
