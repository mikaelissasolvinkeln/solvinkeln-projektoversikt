// ---------------------------------------------------------------------------
// db.js - datalager för Projektöversikt.
//
// Ersätter den gamla artefakt-lagringen (window.storage, scopad till en enskild
// Claude-artefakt) med en riktig delad databas (Supabase/Postgres), samtidigt
// som exakt samma anropskontrakt behålls:
//
//   window.storage.get(key, isProject) -> { value: string } | null
//   window.storage.set(key, value, isProject)
//
// isProject === false  -> personligt/per-webbläsare (t.ex. eget visningsnamn),
//                         sparas alltid lokalt, oavsett Supabase eller ej.
// isProject === true   -> delad data. Sparas i Supabase när config.js har
//                         riktiga uppgifter, annars i localStorage som ett
//                         lokalt testläge (samma kod, ingen omskrivning behövs
//                         den dagen ni kopplar på ett riktigt projekt).
//
// All delad data lagras som rader i en enda tabell, kv_store(key, value),
// eftersom appen redan internt behandlar varje datamängd (projektlistan,
// lägenheterna per projekt, ekonomin per projekt, intresseanmälningarna) som
// EN sammanhållen JSON-klump per nyckel - se schema.sql.
// ---------------------------------------------------------------------------

(function(){
  'use strict';

  const hasSupabase = !!(
    window.SUPABASE_URL && window.SUPABASE_ANON_KEY &&
    window.SUPABASE_URL.indexOf('YOUR_') !== 0 &&
    window.SUPABASE_ANON_KEY.indexOf('YOUR_') !== 0
  );

  const SESSION_FLAG = 'sf-access-granted';
  const LOCAL_PREFIX = 'sf-local:';

  // Inloggningen sparas bara i fliken (sessionStorage): den överlever en omladdning men inte att
  // fliken eller webbläsaren stängs, så man loggar in varje gång man öppnar appen. Lösenordet kan
  // webbläsaren själv spara om man väljer det. Dessutom krävs ny inloggning efter LOGIN_MAX_MS,
  // vilket bara kontrolleras när sidan laddas (ingen kastas ut mitt i arbetet).
  const LOGIN_AT_KEY = 'sf-login-at';
  const LOGIN_MAX_MS = 12 * 60 * 60 * 1000;

  let sb = null;
  if(hasSupabase){
    sb = window.supabase.createClient(window.SUPABASE_URL, window.SUPABASE_ANON_KEY, {
      auth: { storage: window.sessionStorage, persistSession: true, autoRefreshToken: true }
    });
    // Äldre versioner sparade inloggningen permanent i localStorage - städa bort den.
    try{
      Object.keys(localStorage).forEach(k => { if(/^sb-.*-auth-token/.test(k)) localStorage.removeItem(k); });
    }catch(e){ /* localStorage kan vara avstängt */ }
  }

  // ---------- Inloggning (eget konto per medarbetare) ----------
  async function isAuthenticated(){
    if(!hasSupabase) return sessionStorage.getItem(SESSION_FLAG) === '1';
    const { data } = await sb.auth.getSession();
    if(!(data && data.session)) return false;
    const at = parseInt(sessionStorage.getItem(LOGIN_AT_KEY), 10);
    if(!at || Date.now() - at > LOGIN_MAX_MS){
      try{ await sb.auth.signOut({ scope: 'local' }); }catch(e){ /* sessionen tas bort lokalt ändå */ }
      sessionStorage.removeItem(LOGIN_AT_KEY);
      sessionStorage.removeItem(SESSION_FLAG);
      return false;
    }
    return true;
  }

  async function signIn(email, password){
    if(!hasSupabase) return { ok: false, error: 'Kräver att Supabase är påkopplat' };
    const { error } = await sb.auth.signInWithPassword({ email, password });
    if(!error){ sessionStorage.setItem(SESSION_FLAG, '1'); sessionStorage.setItem(LOGIN_AT_KEY, String(Date.now())); }
    return { ok: !error, error: error ? error.message : null };
  }

  async function getCurrentUserInfo(){
    if(!hasSupabase) return { id: null, email: null, name: '' };
    const { data } = await sb.auth.getUser();
    const user = data && data.user;
    if(!user) return { id: null, email: null, name: '' };
    const name = (user.user_metadata && user.user_metadata.name) || '';
    return { id: user.id, email: user.email, name };
  }

  // ---------- Hjälp för nyskapade tabeller: PostgREST's schema-cache kan vara
  // efter direkt efter att en tabell skapats (kortvarigt PGRST205-fel på just
  // det första anropet efter en sidladdning) - ett enda återförsök efter en
  // kort paus räcker för att undvika att det syns för användaren. ----------
  function isSchemaCacheMiss(error){
    return error && error.code === 'PGRST205';
  }
  function wait(ms){ return new Promise(res => setTimeout(res, ms)); }
  async function withCacheRetry(op){
    let result = await op();
    if(isSchemaCacheMiss(result.error)){
      await wait(1500);
      result = await op();
    }
    return result;
  }

  // ---------- Delad ekonomi ----------
  // Ekonomin ligger i Mikaels rader i personal_data. Kontona i EKONOMI_MEDADMIN läser och skriver samma
  // rader (kräver schema-ekonomi-delning.sql). Det gäller nycklar som börjar med "ekonomi-" och kalkylmallen.
  const EKONOMI_AGARE_ID = '5e35722c-d763-4c54-ab20-ee68acf74bb5';
  const EKONOMI_MEDADMIN = ['micheline.touma@solvinkeln.se'];
  function arDeladNyckel(key){ return /^ekonomi-/.test(key) || key === 'nya-projekt-mall'; }
  function radAgare(user, key){
    return arDeladNyckel(key) && EKONOMI_MEDADMIN.indexOf(String(user.email || '').toLowerCase()) >= 0 ? EKONOMI_AGARE_ID : user.id;
  }
  // Varje delad nyckel är ett helt JSON-block. För att två personer inte ska skriva över varandra sparas
  // ett block bara om det är oförändrat på servern sedan vi läste det (updated_at). Annars DELAD_KONFLIKT.
  const deladVersion = {};  // key -> updated_at vid senaste läsning eller sparning (null = raden fanns inte)
  const deladLasFel = {};   // key -> true om senaste läsningen misslyckades
  const deladKo = {};       // key -> kö, så egna läsningar och sparningar av samma nyckel sker i tur och ordning
  function iKo(key, fn){
    const p = (deladKo[key] || Promise.resolve()).then(fn);
    deladKo[key] = p.catch(() => {});
    return p;
  }
  function deladKonflikt(key, opts){
    const e = new Error('Någon annan har sparat ändringar sedan du öppnade sidan. Ladda om sidan och gör om ändringen.');
    e.code = 'DELAD_KONFLIKT';
    if(!(opts && opts.tyst) && window.DB && typeof window.DB.onDeladKonflikt === 'function'){ try{ window.DB.onDeladKonflikt(key); }catch(_){ /* visningen får inte stoppa felet */ } }
    return e;
  }

  // ---------- Privat, personlig data (egen tabell, egen RLS - se schema-personal.sql) ----------
  async function getPersonalData(key){
    if(!hasSupabase) return localGet('personal:' + key);
    const { data: userData } = await sb.auth.getUser();
    if(!userData || !userData.user) return null;
    const delad = arDeladNyckel(key);
    const las = async () => {
      const { data, error } = await withCacheRetry(() => sb.from('personal_data')
        .select('value, updated_at').eq('user_id', radAgare(userData.user, key)).eq('key', key).maybeSingle());
      if(error){ if(delad) deladLasFel[key] = true; throw error; }
      if(delad){ deladVersion[key] = data ? data.updated_at : null; deladLasFel[key] = false; }
      return data ? { value: data.value } : null;
    };
    return delad ? iKo(key, las) : las();
  }
  async function setPersonalData(key, value, opts){
    if(!hasSupabase){ localSet('personal:' + key, value); return; }
    const { data: userData } = await sb.auth.getUser();
    if(!userData || !userData.user) throw new Error('Inte inloggad');
    const agare = radAgare(userData.user, key);
    if(!arDeladNyckel(key)){
      const row = { user_id: agare, key, value, updated_at: new Date().toISOString() };
      const { error } = await withCacheRetry(() => sb.from('personal_data').upsert(row));
      if(error) throw error;
      return;
    }
    return iKo(key, async () => {
      const ny = new Date().toISOString();
      const row = { user_id: agare, key, value, updated_at: ny };
      const kand = deladVersion[key];
      if(kand === undefined){
        // Aldrig läst i den här sessionen: spara som förut, men inte om läsningen misslyckades.
        if(deladLasFel[key]) throw new Error('Datan kunde inte läsas in. Ladda om sidan innan du sparar.');
        const { error } = await withCacheRetry(() => sb.from('personal_data').upsert(row));
        if(error) throw error;
      } else if(kand === null){
        const { error } = await withCacheRetry(() => sb.from('personal_data').insert(row));
        if(error){ if(error.code === '23505') throw deladKonflikt(key, opts); throw error; }
      } else {
        const { data, error } = await withCacheRetry(() => sb.from('personal_data')
          .update({ value, updated_at: ny }).eq('user_id', agare).eq('key', key).eq('updated_at', kand).select('key'));
        if(error) throw error;
        if(!data || !data.length) throw deladKonflikt(key, opts);
      }
      deladVersion[key] = ny;
    });
  }

  // ---------- Liggaren: ärenden som kan tilldelas en kollega (egen tabell,
  // egen RLS - se schema-liggaren.sql). En rad syns bara för den som skapade
  // den och den den är tilldelad till. ----------
  async function listLiggarenTasks(){
    if(!hasSupabase) return JSON.parse(localGet('liggaren-tasks')?.value || '[]');
    const { data, error } = await withCacheRetry(() => sb.from('liggaren_tasks')
      .select('*').order('created_at', { ascending: false }));
    if(error) throw error;
    return data || [];
  }
  async function insertLiggarenTask(row){
    if(!hasSupabase){
      const tasks = JSON.parse(localGet('liggaren-tasks')?.value || '[]');
      const withId = { ...row, id: 'local-' + Date.now(), created_at: new Date().toISOString() };
      tasks.unshift(withId);
      localSet('liggaren-tasks', JSON.stringify(tasks));
      return withId;
    }
    const { data, error } = await withCacheRetry(() => sb.from('liggaren_tasks').insert(row).select().single());
    if(error) throw error;
    return data;
  }
  async function updateLiggarenTask(id, patch){
    if(!hasSupabase){
      const tasks = JSON.parse(localGet('liggaren-tasks')?.value || '[]');
      const next = tasks.map(t => t.id === id ? { ...t, ...patch } : t);
      localSet('liggaren-tasks', JSON.stringify(next));
      return;
    }
    const row = { ...patch, updated_at: new Date().toISOString() };
    const { error } = await withCacheRetry(() => sb.from('liggaren_tasks').update(row).eq('id', id));
    if(error) throw error;
  }
  async function deleteLiggarenTask(id){
    if(!hasSupabase){
      const tasks = JSON.parse(localGet('liggaren-tasks')?.value || '[]');
      localSet('liggaren-tasks', JSON.stringify(tasks.filter(t => t.id !== id)));
      return;
    }
    const { error } = await withCacheRetry(() => sb.from('liggaren_tasks').delete().eq('id', id));
    if(error) throw error;
  }

  // ---------- Tillvalsofferter (egen tabell, se schema-tillval.sql). Inloggade läser och skriver
  // allt. Kunden och entreprenören når bara sin egen rad via funktionerna tillval_offert_hamta och
  // tillval_offert_svara, och bara med exakt rätt länk (share_id). ----------
  async function listTillvalOfferter(projectId){
    if(!hasSupabase) return [];
    const { data, error } = await withCacheRetry(() => sb.from('tillval_offert')
      .select('*').eq('project_id', projectId).order('created_at', { ascending: true }));
    if(error) throw error;
    return data || [];
  }
  async function listTillvalBesvarade(){
    if(!hasSupabase) return [];
    const { data, error } = await sb.from('tillval_offert')
      .select('id, project_id, apt_id, data').eq('typ', 'offert').eq('status', 'besvarad').order('updated_at', { ascending: true });
    if(error) throw error;
    return data || [];
  }
  async function insertTillvalOffert(row){
    if(!hasSupabase) throw new Error('Kräver att Supabase är påkopplat');
    const { data, error } = await withCacheRetry(() => sb.from('tillval_offert').insert(row).select().single());
    if(error) throw error;
    return data;
  }
  async function updateTillvalOffert(id, patch){
    if(!hasSupabase) throw new Error('Kräver att Supabase är påkopplat');
    const row = { ...patch, updated_at: new Date().toISOString() };
    const { error } = await withCacheRetry(() => sb.from('tillval_offert').update(row).eq('id', id));
    if(error) throw error;
  }
  async function deleteTillvalOffert(id){
    if(!hasSupabase) throw new Error('Kräver att Supabase är påkopplat');
    const { error } = await withCacheRetry(() => sb.from('tillval_offert').delete().eq('id', id));
    if(error) throw error;
  }
  async function getPublicTillval(shareId){
    if(!hasSupabase) return null;
    const { data, error } = await sb.rpc('tillval_offert_hamta', { p_share_id: shareId });
    if(error) throw error;
    return data || null;
  }
  async function svaraTillval(shareId, svar){
    if(!hasSupabase) throw new Error('Kräver att Supabase är påkopplat');
    const { data, error } = await sb.rpc('tillval_offert_svara', { p_share_id: shareId, p_svar: svar });
    if(error) throw error;
    return data;
  }

  // ---------- Nya projekt: projektkalkyler under utvärdering (egen tabell,
  // egen RLS - se schema-nya-projekt.sql). En rad kan göras publikt läsbar
  // (utan inloggning) via getPublicNyaProjekt när den delas som
  // investeringspropå. ----------
  async function listNyaProjekt(){
    // Bolagsrapporter (delningslänkar för Koncern → Bolag) ligger i samma tabell men hör inte hemma i listan.
    const ejRapport = r => !(r && r.data && (r.data.typ === 'bolagsrapport' || r.data.typ === 'agarrapport'));
    if(!hasSupabase) return JSON.parse(localGet('nya-projekt')?.value || '[]').filter(ejRapport);
    const { data, error } = await withCacheRetry(() => sb.from('nya_projekt')
      .select('*').order('created_at', { ascending: false }));
    if(error) throw error;
    return (data || []).filter(ejRapport);
  }
  async function getNyaProjektRow(id){
    if(!hasSupabase) return JSON.parse(localGet('nya-projekt')?.value || '[]').find(r => r.id === id) || null;
    const { data, error } = await withCacheRetry(() => sb.from('nya_projekt').select('*').eq('id', id).maybeSingle());
    if(error) throw error;
    return data || null;
  }
  async function insertNyaProjekt(row){
    if(!hasSupabase){
      const list = JSON.parse(localGet('nya-projekt')?.value || '[]');
      const withId = { ...row, id: 'local-' + Date.now(), created_at: new Date().toISOString(), updated_at: new Date().toISOString() };
      list.unshift(withId);
      localSet('nya-projekt', JSON.stringify(list));
      return withId;
    }
    const { data, error } = await withCacheRetry(() => sb.from('nya_projekt').insert(row).select().single());
    if(error) throw error;
    return data;
  }
  async function updateNyaProjekt(id, patch){
    if(!hasSupabase){
      const list = JSON.parse(localGet('nya-projekt')?.value || '[]');
      const next = list.map(p => p.id === id ? { ...p, ...patch } : p);
      localSet('nya-projekt', JSON.stringify(next));
      return;
    }
    const row = { ...patch, updated_at: new Date().toISOString() };
    const { error } = await withCacheRetry(() => sb.from('nya_projekt').update(row).eq('id', id));
    if(error) throw error;
  }
  async function deleteNyaProjekt(id){
    if(!hasSupabase){
      const list = JSON.parse(localGet('nya-projekt')?.value || '[]');
      localSet('nya-projekt', JSON.stringify(list.filter(p => p.id !== id)));
      return;
    }
    const { error } = await withCacheRetry(() => sb.from('nya_projekt').delete().eq('id', id));
    if(error) throw error;
  }
  async function getPublicNyaProjekt(shareId){
    if(!hasSupabase) return null;
    // Funktionen nya_projekt_delad (schema-nya-projekt-sakerhet.sql) lämnar bara ut raden för exakt
    // den länk man har. Det går inte att lista delade rader via den.
    const r = await sb.rpc('nya_projekt_delad', { p_share_id: shareId });
    if(!r.error){ const d = Array.isArray(r.data) ? r.data[0] : r.data; return d || null; }
    // Äldre databas där funktionen inte finns än: läs raden direkt ur tabellen.
    const { data, error } = await sb.from('nya_projekt').select('*').eq('share_id', shareId).eq('is_public', true).maybeSingle();
    if(error) throw error;
    return data || null;
  }

  // ---------- Ägarportal (Prosavio): portal_users + portal_rapport, se schema-portal.sql ----------
  async function getPortalUser(){
    if(!hasSupabase) return null;
    const { data: userData } = await sb.auth.getUser();
    const email = userData && userData.user && userData.user.email ? userData.user.email.toLowerCase() : null;
    if(!email) return null;
    const { data, error } = await withCacheRetry(() => sb.from('portal_users').select('*').ilike('email', email).maybeSingle());
    if(error){ if(error.code === 'PGRST205' || error.code === '42P01') return null; throw error; }
    return data || null;
  }
  async function listPortalUsers(){
    if(!hasSupabase) return [];
    const { data, error } = await withCacheRetry(() => sb.from('portal_users').select('*').order('email'));
    if(error) throw error;
    return data || [];
  }
  async function getPortalRapport(id){
    if(!hasSupabase) return JSON.parse(localGet('portal-rapport-' + id)?.value || 'null');
    const { data, error } = await withCacheRetry(() => sb.from('portal_rapport').select('*').eq('id', id).maybeSingle());
    if(error) throw error;
    return data || null;
  }
  async function upsertPortalRapport(row){
    if(!hasSupabase){ localSet('portal-rapport-' + row.id, JSON.stringify(row)); return; }
    const { error } = await withCacheRetry(() => sb.from('portal_rapport').upsert(row, { onConflict: 'id' }));
    if(error) throw error;
  }
  async function signOut(){
    sessionStorage.removeItem(SESSION_FLAG);
    if(hasSupabase) await sb.auth.signOut();
  }

  // ---------- Lokalt lager (personlig data + testläge utan Supabase) ----------
  function localGet(key){
    const raw = localStorage.getItem(LOCAL_PREFIX + key);
    return raw === null ? null : { value: raw };
  }
  function localSet(key, value){
    localStorage.setItem(LOCAL_PREFIX + key, value);
  }

  // ---------- Supabase-lager (delad data) ----------
  async function remoteGet(key){
    const { data, error } = await sb.from('kv_store').select('value').eq('key', key).maybeSingle();
    if(error) throw error;
    return data ? { value: data.value } : null;
  }
  async function remoteSet(key, value){
    const { error } = await sb.from('kv_store').upsert({
      key, value,
      updated_by: window.myName || null,
      updated_at: new Date().toISOString()
    });
    if(error) throw error;
  }

  window.storage = {
    async get(key, isProject){
      if(!isProject || !hasSupabase) return localGet(key);
      return remoteGet(key);
    },
    async set(key, value, isProject){
      if(!isProject || !hasSupabase){ localSet(key, value); return; }
      return remoteSet(key, value);
    }
  };

  // ---------- Live-uppdateringar från andra användare ----------
  // App.js registrerar en lyssnare (en enda) som får reda på VILKEN nyckel som
  // ändrats, och avgör själv om den aktuella vyn behöver laddas om.
  const listeners = [];
  function notify(key){
    listeners.forEach(cb => { try{ cb(key); }catch(e){ /* en trasig lyssnare ska inte stoppa de andra */ } });
  }

  // Lokalt testläge: localStorage skickar ett 'storage'-event till ANDRA flikar
  // (inte den flik som själv skrev), vilket gör att man kan testa delning genom
  // att öppna appen i två flikar redan innan Supabase är påkopplat.
  window.addEventListener('storage', (e) => {
    if(e.key && e.key.indexOf(LOCAL_PREFIX) === 0){
      notify(e.key.slice(LOCAL_PREFIX.length));
    }
  });

  if(hasSupabase){
    sb.channel('kv_store-changes')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'kv_store' }, (payload) => {
        const row = payload.new || payload.old;
        if(row && row.key) notify(row.key);
      })
      .subscribe();
  }

  window.DB = {
    // Den inloggade klienten. Används av assistenten, som bara får läsa den inloggades egna rader.
    getClient: () => sb,
    isAuthenticated,
    signIn,
    getCurrentUserInfo,
    getPersonalData,
    setPersonalData,
    listLiggarenTasks,
    insertLiggarenTask,
    updateLiggarenTask,
    deleteLiggarenTask,
    listNyaProjekt,
    insertNyaProjekt,
    updateNyaProjekt,
    deleteNyaProjekt,
    getPublicNyaProjekt,
    getNyaProjektRow,
    getPortalUser,
    listPortalUsers,
    getPortalRapport,
    upsertPortalRapport,
    signOut,
    listTillvalOfferter,
    listTillvalBesvarade,
    insertTillvalOffert,
    updateTillvalOffert,
    deleteTillvalOffert,
    getPublicTillval,
    svaraTillval,
    onDeladKonflikt: null,
    onRemoteChange(cb){ listeners.push(cb); },
    hasSupabase
  };
})();
