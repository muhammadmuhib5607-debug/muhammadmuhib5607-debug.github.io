'use strict';
/* Muhib Temp Mail — provider adapters + saved mailboxes (localStorage) + OTP helper.
   v2: race-safe polling, honest host status, local QR, hardened storage/import. */
const $ = id => document.getElementById(id);
const STORE_KEY = 'muhibTempMail.v1'; // guest profile (legacy key, kept for migration)
const ACCOUNTS_KEY = 'muhibTempMail.accounts.v1';
const SESSION_KEY = 'muhibTempMail.session.v1';
const BLOCKED_DOMAINS = new Set(['adultsexshop.com','g2g.com','cmcmarkets.com','offgamers.com','safufinance.vip','db-nft.nl','tradingsafely.net','xcode-cards.com']);
const SUSPICIOUS = /(casino|betting|adult|porn|xxx|viagra|crypto-?invest|free-?money)/i;

/* ---------- Storage (validated + quota-safe) ---------- */
function sanitizeMailbox(raw){
  if(!raw || typeof raw !== 'object') return null;
  const address = String(raw.address || '').trim().toLowerCase();
  if(!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(address)) return null;
  if(!Providers[raw.provider]) return null;
  const at = address.lastIndexOf('@');
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id : newId(),
    provider: raw.provider,
    address,
    username: String(raw.username || address.slice(0, at)),
    domain: String(raw.domain || address.slice(at + 1)),
    label: String(raw.label || '').slice(0, 60),
    unread: Number.isFinite(raw.unread) ? Math.max(0, raw.unread) : 0,
    order: Number.isFinite(raw.order) && raw.order > 0 ? raw.order : null,
    createdAt: raw.createdAt || null,
    secret: (raw.secret && typeof raw.secret === 'object') ? raw.secret : {}
  };
}
function loadStore(){
  let raw = {};
  try{ raw = JSON.parse(localStorage.getItem(STORE_KEY)) || {}; }catch(e){ raw = {}; }
  return normalizeStore(raw);
}
function normalizeStore(raw){
  if(!raw || typeof raw !== 'object' || Array.isArray(raw)) raw = {};
  const seen = new Set();
  const mailboxes = (Array.isArray(raw.mailboxes) ? raw.mailboxes : [])
    .map(sanitizeMailbox).filter(Boolean)
    .filter(mb => { const k = mb.provider + '|' + mb.address; if(seen.has(k)) return false; seen.add(k); return true; });
  const ids = new Set();
  mailboxes.forEach(mb => { if(ids.has(mb.id)) mb.id = newId(); ids.add(mb.id); });
  sortMailboxes(mailboxes); // migration: oldest first, stable numbering 1,2,3…
  return {
    mailboxes,
    activeId: mailboxes.some(m => m.id === raw.activeId) ? raw.activeId : (mailboxes[0] ? mailboxes[0].id : null),
    theme: raw.theme === 'light' || raw.theme === 'dark' ? raw.theme
      : (window.matchMedia && matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'),
    readIds: (raw.readIds && typeof raw.readIds === 'object' && !Array.isArray(raw.readIds)) ? raw.readIds : {}
  };
}
function mailboxTime(mb){
  const t = Date.parse((mb && mb.createdAt) || '');
  return Number.isFinite(t) ? t : null;
}
/* Numbering order: saved `order` first, then creation date (oldest first).
   Legacy saved data without order gets numbers by creation date; entries
   without a date keep their existing relative order. Renumbers 1..n. */
function sortMailboxes(list){
  list.sort((a, b) => {
    const ao = Number.isFinite(a.order) ? a.order : null;
    const bo = Number.isFinite(b.order) ? b.order : null;
    if(ao !== null && bo !== null && ao !== bo) return ao - bo;
    if(ao !== null && bo === null) return -1;
    if(ao === null && bo !== null) return 1;
    const at = mailboxTime(a), bt = mailboxTime(b);
    if(at !== null && bt !== null && at !== bt) return at - bt;
    return 0;
  });
  list.forEach((mb, i) => { mb.order = i + 1; });
  return list;
}
function newId(){ return 'mb' + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36); }
let store = null; // set after Providers is defined (sanitizeMailbox needs it)
let accountsDb = {users:[], sessionUserId:null};
let currentUserId = null;
let saveWarned = false;
function saveStore(){
  try{
    const keys = Object.keys(store.readIds);
    if(keys.length > 800) keys.slice(0, keys.length - 800).forEach(k => delete store.readIds[k]);
    const user = currentUser();
    if(user){
      user.data = JSON.parse(JSON.stringify(store)); // mails/settings sirf is account mein
      saveAccounts();
    }else{
      localStorage.setItem(STORE_KEY, JSON.stringify(store)); // guest profile
    }
  }catch(e){
    if(!saveWarned){ saveWarned = true; toast('⚠ Browser storage is full — export a backup, then delete old mailboxes.'); }
  }
}

let messages = [];            // messages of the ACTIVE mailbox only
let messagesForId = null;     // which mailbox `messages` belongs to
let providerState = {};       // id -> {online, domains, note, error}
let currentReader = null;
let refreshSeq = 0;           // race guard: only the latest refresh may render
let refreshing = false;
let savedRenderSig = '';
let inboxRenderSig = '';

/* ---------- Small helpers ---------- */
function toast(text){
  const t = $('toast'); t.textContent = text; t.hidden = false;
  clearTimeout(t._h); t._h = setTimeout(() => { t.hidden = true; }, 3000);
}
async function copyText(text, okMsg){
  let ok = false;
  try{ await navigator.clipboard.writeText(text); ok = true; }
  catch(e){
    try{
      const ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      ok = document.execCommand('copy'); ta.remove();
    }catch(err){ ok = false; }
  }
  toast(ok ? (okMsg || 'Copied ✓') : 'Copy failed — long-press to copy manually');
  return ok;
}
function esc(s){
  return String(s ?? '').replace(/[&<>"']/g, c =>
    ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}
function randUser(){
  const words = ['muhib','harry','boss','tiger','lion','star','king','cool','fast','smart','happy','royal'];
  return words[Math.floor(Math.random() * words.length)] + Math.floor(1000 + Math.random() * 90000);
}
function randPass(){
  const a = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  const buf = new Uint32Array(16);
  (window.crypto || {}).getRandomValues ? crypto.getRandomValues(buf)
    : buf.forEach((_, i) => { buf[i] = Math.floor(Math.random() * 1e9); });
  return Array.from(buf, n => a[n % a.length]).join('');
}
async function fetchJSON(url, opts = {}, timeoutMs = 20000){
  const ctrl = new AbortController();
  const h = setTimeout(() => ctrl.abort(), timeoutMs);
  try{
    const res = await fetch(url, Object.assign({}, opts, {signal: ctrl.signal}));
    const text = await res.text();
    let data = null; try{ data = JSON.parse(text); }catch(e){ /* non-JSON body */ }
    if(!res.ok){
      const detail = data && (data.error || data.message || data.detail || data['hydra:description']);
      throw new Error(typeof detail === 'string' && detail ? detail : ('Server error (HTTP ' + res.status + ')'));
    }
    return data;
  }catch(e){
    if(e.name === 'AbortError') throw new Error('Host is slow / timed out — try again');
    if(e instanceof TypeError) throw new Error('Network problem — check your internet');
    throw e;
  } finally { clearTimeout(h); }
}
function stripHtml(html){
  if(!html) return '';
  try{
    const doc = new DOMParser().parseFromString(String(html), 'text/html');
    doc.querySelectorAll('script,style').forEach(n => n.remove());
    return (doc.body ? doc.body.textContent : '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  }catch(e){ return String(html).replace(/<[^>]*>/g, ' ').trim(); }
}
function msgTime(m){
  const t = Date.parse(m.date || '');
  return Number.isNaN(t) ? 0 : t;
}
function formatDate(d){
  if(!d) return '';
  const t = new Date(d);
  if(Number.isNaN(t.getTime())) return String(d).slice(0, 24);
  const today = new Date().toDateString() === t.toDateString();
  return today ? t.toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'})
               : t.toLocaleDateString([], {day:'numeric', month:'short'}) + ' ' +
                 t.toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'});
}

/* ---------- OTP / link extraction (scored, fewer false positives) ---------- */
function extractCodes(text){
  if(!text) return [];
  const clean = String(text).replace(/\s+/g, ' ');
  const scored = new Map(); // code -> score
  const add = (code, score) => {
    if(!code) return;
    code = code.trim();
    if(code.length < 4 || code.length > 8) return;
    if(/^(19|20)\d\d$/.test(code)) return;                    // year
    if(/^\d{8}$/.test(code) && /^(19|20)/.test(code)) return; // YYYYMMDD date
    if(!/\d/.test(code)) return;
    scored.set(code, Math.max(scored.get(code) || 0, score));
  };
  let m;
  const kw = '(?:otp|one[- ]?time (?:code|password)|verification code|verify code|security code|passcode|pin code|confirmation code|login code|code is|code:|pin is)';
  const afterKw = new RegExp(kw + '[^A-Za-z0-9]{0,24}([A-Za-z0-9]{4,8})\\b', 'gi');
  while((m = afterKw.exec(clean))) add(m[1], 100);
  const beforeKw = /\b([0-9]{4,8})\b[^.\n]{0,30}?(?:is your|your)\s+(?:otp|code|verification|pin)/gi;
  while((m = beforeKw.exec(clean))) add(m[1], 95);
  const spaced = /(?:otp|code|pin)[^0-9]{0,24}((?:\d[ -]){3,7}\d)\b/gi;
  while((m = spaced.exec(clean))) add(m[1].replace(/[ -]/g, ''), 90);
  const spacedBefore = /\b((?:\d[ -]){3,7}\d)\b[^.\n]{0,30}?(?:otp|code|pin|verification)/gi;
  while((m = spacedBefore.exec(clean))) add(m[1].replace(/[ -]/g, ''), 88);
  if(!scored.size){
    const six = /\b([0-9]{6})\b/g;
    while((m = six.exec(clean))) add(m[1], 40);
  }
  return [...scored.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(e => e[0]);
}
function extractLinks(text){
  if(!text) return [];
  const urls = String(text).match(/https?:\/\/[^\s"'<>)\]]+/gi) || [];
  const cleaned = urls.map(u => u.replace(/[.,;:!?]+$/, ''));
  const good = cleaned.filter(u => /verify|confirm|activate|otp|auth|login|reset|sign-?in/i.test(u));
  return [...new Set(good)].slice(0, 3);
}

/* ---------- Providers ----------
   list(mb, {light:true}) returns summaries without fetching every body
   (used for saved-mailbox unread counts — much gentler on rate limits). */
const Providers = {
  tmf: {
    name: 'Temp-Mail-Free',
    note: 'Many domains. No password needed — the address itself opens the inbox, so keep it private and use a random username. Messages are cleaned by the host after about 7 days.',
    async domains(){
      const d = await fetchJSON('https://temp-mail-free.com/api/domains/', {}, 15000);
      const list = (d.domains || [])
        .filter(x => typeof x === 'string' && !BLOCKED_DOMAINS.has(x) && !SUSPICIOUS.test(x))
        .sort((a, b) => (a === 'temp-mail-free.com' ? -1 : b === 'temp-mail-free.com' ? 1 : a.localeCompare(b)));
      if(!list.length) throw new Error('No domains right now');
      return list;
    },
    async create(username, domain){
      const address = username + '@' + domain;
      const existing = await this.list({address, username, domain});
      return {address, username, domain, secret:{}, existingCount: existing.length};
    },
    async list(mb){
      const d = await fetchJSON(
        `https://temp-mail-free.com/api/email/${encodeURIComponent(mb.domain)}/${encodeURIComponent(mb.username)}/?page=1&limit=50`,
        {}, 20000);
      return (d.emails || []).map(e => ({
        id: String(e.id),
        from: e.sender || e.from || 'Unknown',
        subject: e.subject || '(no subject)',
        date: e.time || e.date || e.created_at || '',
        text: e.body || e.text || stripHtml(e.html_body || e.html || ''),
        html: e.html_body || e.html || ''
      }));
    },
    async remove(mb, id){
      await fetchJSON(
        `https://temp-mail-free.com/api/email/${encodeURIComponent(mb.domain)}/${encodeURIComponent(mb.username)}/${encodeURIComponent(id)}`,
        {method:'DELETE'}, 15000);
    }
  },
  guerrilla: {
    name: 'Guerrilla Mail',
    note: 'Classic temp mail host. The same username works again later; old messages expire after about 1 hour on this host.',
    _bodyCache: new Map(),
    async domains(){
      // Honest online check: the API must actually answer.
      const d = await fetchJSON('https://api.guerrillamail.com/ajax.php?f=get_email_address', {}, 12000);
      if(!d || !d.sid_token) throw new Error('Host not responding');
      return ['guerrillamailblock.com'];
    },
    async session(username){
      const first = await fetchJSON('https://api.guerrillamail.com/ajax.php?f=get_email_address', {}, 15000);
      if(!first || !first.sid_token) throw new Error('Guerrilla Mail did not start a session');
      const set = await fetchJSON(
        `https://api.guerrillamail.com/ajax.php?f=set_email_user&email_user=${encodeURIComponent(username)}&sid_token=${encodeURIComponent(first.sid_token)}`,
        {}, 15000);
      if(!set || !set.email_addr) throw new Error('That username was rejected — try another');
      const actualUser = String(set.email_addr).split('@')[0];
      return {sid: set.sid_token || first.sid_token, address: set.email_addr, username: actualUser};
    },
    async create(username, domain){
      const s = await this.session(username);
      // The host may assign a different username if the requested one is taken.
      return {address: s.username + '@' + domain, username: s.username, domain, secret:{sid:s.sid}};
    },
    async list(mb, opts = {}){
      const fetchList = token => fetchJSON(
        `https://api.guerrillamail.com/ajax.php?f=get_email_list&offset=0&sid_token=${encodeURIComponent(token)}`,
        {}, 15000);
      let sid = mb.secret && mb.secret.sid;
      let d = null;
      if(sid){ try{ d = await fetchList(sid); }catch(e){ d = null; } }
      if(!d || !Array.isArray(d.list)){
        const s = await this.session(mb.username);
        mb.secret = Object.assign({}, mb.secret, {sid: s.sid});
        saveStore();
        sid = s.sid;
        d = await fetchList(sid);
      }
      const items = (d.list || []).filter(e => String(e.mail_id) !== '1'); // id 1 = host welcome mail
      const out = [];
      for(const e of items.slice(0, 25)){
        const id = String(e.mail_id);
        let full = this._bodyCache.get(mb.id + ':' + id) || null;
        if(!full && !opts.light){
          try{
            full = await fetchJSON(
              `https://api.guerrillamail.com/ajax.php?f=fetch_email&email_id=${encodeURIComponent(id)}&sid_token=${encodeURIComponent(sid)}`,
              {}, 15000);
            if(full && full.mail_body) this._bodyCache.set(mb.id + ':' + id, full);
          }catch(err){ full = null; }
        }
        const src = full || e;
        out.push({
          id,
          from: src.mail_from || e.mail_from || 'Unknown',
          subject: src.mail_subject || e.mail_subject || '(no subject)',
          date: src.mail_timestamp ? new Date(Number(src.mail_timestamp) * 1000).toISOString()
                                   : (src.mail_date || e.mail_date || ''),
          text: stripHtml(src.mail_body || src.mail_excerpt || e.mail_excerpt || ''),
          html: src.mail_body || ''
        });
      }
      return out;
    },
    async remove(mb, id){
      const sid = mb.secret && mb.secret.sid;
      if(!sid) throw new Error('Session expired — refresh the inbox first');
      await fetchJSON(
        `https://api.guerrillamail.com/ajax.php?f=del_email&email_ids[]=${encodeURIComponent(id)}&sid_token=${encodeURIComponent(sid)}`,
        {}, 15000);
      this._bodyCache.delete(mb.id + ':' + id);
    }
  }
};
function mailTmAdapter(base, name){
  return {
    name,
    note: 'Account-based host with password login (saved in your browser). Shown only when it has active domains.',
    _bodyCache: new Map(),
    async domains(){
      const d = await fetchJSON(base + '/domains', {headers:{Accept:'application/json'}}, 9000);
      const list = ((d && d['hydra:member']) || [])
        .filter(x => x && x.domain && x.isActive !== false && !x.isPrivate)
        .map(x => x.domain);
      if(!list.length) throw new Error('No active domains right now');
      return list;
    },
    async create(username, domain){
      const address = username + '@' + domain;
      const password = randPass();
      await fetchJSON(base + '/accounts', {method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({address, password})}, 15000);
      const tok = await fetchJSON(base + '/token', {method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({address, password})}, 15000);
      return {address, username, domain, secret:{password, token: tok.token}};
    },
    async token(mb, force){
      if(!force && mb.secret && mb.secret.token) return mb.secret.token;
      if(!mb.secret || !mb.secret.password) throw new Error('Saved login missing for this mailbox');
      const tok = await fetchJSON(base + '/token', {method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({address: mb.address, password: mb.secret.password})}, 15000);
      mb.secret.token = tok.token; saveStore();
      return tok.token;
    },
    async list(mb, opts = {}){
      let token = await this.token(mb);
      let d;
      try{
        d = await fetchJSON(base + '/messages?page=1', {headers:{Authorization:'Bearer ' + token}}, 15000);
      }catch(e){
        token = await this.token(mb, true);
        d = await fetchJSON(base + '/messages?page=1', {headers:{Authorization:'Bearer ' + token}}, 15000);
      }
      const items = (d && d['hydra:member']) || [];
      const out = [];
      for(const it of items.slice(0, 25)){
        const id = String(it.id);
        let m = this._bodyCache.get(mb.id + ':' + id) || null;
        if(!m && !opts.light){
          try{
            m = await fetchJSON(base + '/messages/' + encodeURIComponent(id),
              {headers:{Authorization:'Bearer ' + token}}, 15000);
            this._bodyCache.set(mb.id + ':' + id, m);
          }catch(e){ m = null; }
        }
        if(m){
          out.push({id, from:(m.from && (m.from.address || m.from.name)) || 'Unknown',
            subject:m.subject || '(no subject)', date:m.createdAt || '',
            text:m.text || stripHtml((m.html || []).join('')), html:(m.html || []).join('')});
        }else{
          out.push({id, from:(it.from && it.from.address) || 'Unknown',
            subject:it.subject || '(no subject)', date:it.createdAt || '',
            text:it.intro || '', html:''});
        }
      }
      return out;
    },
    async remove(mb, id){
      const token = await this.token(mb);
      await fetchJSON(base + '/messages/' + encodeURIComponent(id),
        {method:'DELETE', headers:{Authorization:'Bearer ' + token}}, 15000);
      this._bodyCache.delete(mb.id + ':' + id);
    }
  };
}
Providers.mailtm = mailTmAdapter('https://api.mail.tm', 'mail.tm');
Providers.mailgw = mailTmAdapter('https://api.mail.gw', 'mail.gw');
/* ---------- GrabMail network: grabmail.io / mixozia.com / linqmail.com ----------
   Public API, no key, CORS open (live-tested 2026-12-22). Address exists the
   moment mail arrives; anyone who knows the address can read it. 30-day retention. */
let grabDomainsCache = null;
function grabAdapter(domain){
  return {
    name: domain,
    note: 'GrabMail network host — zero setup, no password. Anyone who knows the address can read its inbox, so use a random username and keep it private. Messages are deleted after 30 days.',
    _bodyCache: new Map(),
    async domains(){
      if(!grabDomainsCache){
        grabDomainsCache = fetchJSON('https://grabmail.io/api/v1/domains', {}, 12000)
          .catch(e => { grabDomainsCache = null; throw e; });
      }
      const d = await grabDomainsCache;
      const list = (d && d.public) || [];
      if(!list.includes(domain)) throw new Error('Domain not available right now');
      return [domain];
    },
    async create(username, dom){
      const address = username + '@' + dom;
      const existing = await this.list({address, username, domain: dom}, {light:true});
      return {address, username, domain: dom, secret:{}, existingCount: existing.length};
    },
    async list(mb, opts = {}){
      const d = await fetchJSON(
        'https://grabmail.io/api/v1/mailbox?address=' + encodeURIComponent(mb.address) + '&limit=50',
        {}, 15000);
      const out = [];
      for(const e of (d.messages || []).slice(0, 25)){
        const id = String(e.id);
        let full = this._bodyCache.get(mb.id + ':' + id) || null;
        if(!full && !opts.light){
          try{
            full = await fetchJSON(
              'https://grabmail.io/api/v1/message/' + encodeURIComponent(id) +
              '?mailbox=' + encodeURIComponent(mb.address), {}, 15000);
            if(full) this._bodyCache.set(mb.id + ':' + id, full);
          }catch(err){ full = null; }
        }
        const src = full || e;
        out.push({
          id,
          from: src.from || e.from || 'Unknown',
          subject: src.subject || e.subject || '(no subject)',
          date: src.date || e.date || '',
          text: src.text || stripHtml(src.html || ''),
          html: src.html || ''
        });
      }
      return out;
    },
    async remove(mb, id){
      await fetchJSON(
        'https://grabmail.io/api/v1/message/' + encodeURIComponent(id) +
        '?mailbox=' + encodeURIComponent(mb.address), {method:'DELETE'}, 15000);
      this._bodyCache.delete(mb.id + ':' + id);
    }
  };
}
Providers.grabmail = grabAdapter('grabmail.io');
Providers.mixozia = grabAdapter('mixozia.com');
Providers.linqmail = grabAdapter('linqmail.com');

/* ---------- Screenshot hosts jo browser se kaam NAHI karte (live-tested 2026-12-22) ----------
   Sach ye hai: in ki API ya to hai hi nahi, ya browser (CORS) se blocked hai.
   Is liye ye host list mein saaf Offline dikhte hain — jhoot-moot Online nahi. */
function unavailableHost(name, reason, note){
  return {
    name, note, unavailable: true,
    async domains(){ throw new Error(reason); },
    async create(){ throw new Error(reason); },
    async list(){ throw new Error(reason); },
    async remove(){ throw new Error(reason); }
  };
}
Providers.harakiri = unavailableHost('harakirimail.com',
  'API available nahi — site browser se blocked hai',
  'HarakiriMail ki koi public API nahi mili aur site direct requests block karti hai (403), is liye ye host is website se nahi chal sakta.');
Providers.catchmail = unavailableHost('catchmail.io',
  'API hai lekin browser se blocked (CORS)',
  'Catchmail ki free API hai, lekin wo doosri websites (browser) se access allow nahi karti, is liye yahan inbox nahi khul sakta.');
Providers.throwaway = unavailableHost('throwawaymail.app',
  'API hai lekin browser se blocked (CORS)',
  'ThrowawayMail ki free API hai (10 minute wale mailbox), lekin browser access allow nahi, is liye yahan nahi chal sakta.');
Providers.grrla = unavailableHost('grr.la',
  'API se ye domain nahi milta',
  'grr.la Guerrilla Mail ka domain hai, lekin un ki API sirf guerrillamailblock.com address deti hai — upar Guerrilla Mail host use karo.');



/* ---------- Accounts (local-only auth; storage layer ready for a future backend) ----------
   Accounts + each account's mails/settings live in localStorage on this device.
   Passwords are stored only as salted SHA-256 hashes (WebCrypto), never plain.
   This is local convenience auth, not server security, and does not sync devices. */
function currentUser(){
  return accountsDb.users.find(u => u.id === currentUserId) || null;
}
function sanitizeUser(raw){
  if(!raw || typeof raw !== 'object') return null;
  const login = normalizeLogin(raw.login);
  if(!login || typeof raw.salt !== 'string' || typeof raw.hash !== 'string') return null;
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id : newId(),
    name: String(raw.name || login).slice(0, 40),
    login, salt: raw.salt, hash: raw.hash,
    createdAt: raw.createdAt || null,
    data: (raw.data && typeof raw.data === 'object') ? raw.data : {}
  };
}
function loadAccounts(){
  let raw = {};
  try{ raw = JSON.parse(localStorage.getItem(ACCOUNTS_KEY)) || {}; }catch(e){ raw = {}; }
  const users = (Array.isArray(raw.users) ? raw.users : []).map(sanitizeUser).filter(Boolean);
  const seen = new Set();
  accountsDb = {
    users: users.filter(u => { if(seen.has(u.login)) return false; seen.add(u.login); return true; }),
    sessionUserId: typeof raw.sessionUserId === 'string' ? raw.sessionUserId : null
  };
  let sessionId = accountsDb.sessionUserId;
  try{ sessionId = sessionStorage.getItem(SESSION_KEY) || sessionId; }catch(e){}
  currentUserId = accountsDb.users.some(u => u.id === sessionId) ? sessionId : null;
}
function saveAccounts(){
  localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(accountsDb));
}
function normalizeLogin(v){
  const login = String(v || '').trim().toLowerCase();
  if(login.includes('@')) return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(login) ? login : '';
  return /^[a-z0-9._-]{3,30}$/.test(login) ? login : '';
}
function randomSalt(){
  const buf = new Uint8Array(16);
  if(window.crypto && crypto.getRandomValues) crypto.getRandomValues(buf);
  else for(let i = 0; i < buf.length; i++) buf[i] = Math.floor(Math.random() * 256);
  return Array.from(buf, b => b.toString(16).padStart(2, '0')).join('');
}
async function hashPassword(password, salt){
  const text = salt + '::' + password;
  if(window.crypto && crypto.subtle && crypto.subtle.digest){
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
  }
  // Fallback only where WebCrypto is unavailable (e.g. non-secure context):
  // iterated FNV-1a so the plain password is still never stored.
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  for(let round = 0; round < 5000; round++){
    for(let i = 0; i < text.length; i++){
      h1 = Math.imul(h1 ^ text.charCodeAt(i), 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ (text.charCodeAt(i) + round), 0x85ebca6b) >>> 0;
    }
  }
  return 'fnv' + h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}
function safeEqual(a, b){
  a = String(a || ''); b = String(b || '');
  let diff = a.length ^ b.length;
  const len = Math.max(a.length, b.length);
  for(let i = 0; i < len; i++) diff |= (a.charCodeAt(i % (a.length || 1)) || 0) ^ (b.charCodeAt(i % (b.length || 1)) || 0);
  return diff === 0;
}
function initials(name, login){
  const src = String(name || login || '?').trim();
  const parts = src.split(/[\s@._-]+/).filter(Boolean);
  return ((parts[0] || '?')[0] + ((parts[1] || '')[0] || '')).toUpperCase();
}
function guestMailCount(){
  if(currentUser()) return 0;
  return store ? store.mailboxes.length : 0;
}
function migrateGuestMails(user){
  const guest = loadStore();
  if(!guest.mailboxes.length) return 0;
  const data = normalizeStore(user.data);
  let moved = 0;
  for(const mb of guest.mailboxes){
    if(data.mailboxes.some(m => m.provider === mb.provider && m.address === mb.address)) continue;
    const copy = JSON.parse(JSON.stringify(mb));
    const oldId = copy.id;
    copy.id = newId();
    copy.order = data.mailboxes.length + 1;
    data.mailboxes.push(copy);
    Object.keys(guest.readIds).forEach(k => {
      if(k.startsWith(oldId + ':')) data.readIds[copy.id + k.slice(oldId.length)] = 1;
    });
    moved++;
  }
  sortMailboxes(data.mailboxes);
  if(!data.activeId && data.mailboxes.length) data.activeId = data.mailboxes[0].id;
  user.data = data;
  // Guest profile khali kar do taake mails do jagah na rahein (theme guest ka rehne do)
  try{ localStorage.setItem(STORE_KEY, JSON.stringify({mailboxes:[], activeId:null, theme:guest.theme, readIds:{}})); }catch(e){}
  return moved;
}
function setSession(userId, remember){
  currentUserId = userId;
  accountsDb.sessionUserId = remember ? userId : null;
  try{
    if(userId && !remember) sessionStorage.setItem(SESSION_KEY, userId);
    else sessionStorage.removeItem(SESSION_KEY);
  }catch(e){}
  saveAccounts();
}
function activateProfile(){
  const user = currentUser();
  store = user ? normalizeStore(user.data) : loadStore();
  if(user) user.data = JSON.parse(JSON.stringify(store));
  savedRenderSig = ''; inboxRenderSig = '';
  clearInboxState();
  applyTheme();
  renderAccount();
  renderSaved(true);
  renderActive();
  setView(document.body.dataset.view || 'create');
  if(activeMailbox()) showInboxSkeleton();
  refreshInbox();
}
async function signupAccount(name, loginRaw, password, password2, remember, migrate){
  name = String(name || '').trim().slice(0, 40);
  const login = normalizeLogin(loginRaw);
  if(name.length < 2) throw new Error('Apna naam likho (kam az kam 2 letters).');
  if(!login) throw new Error('Sahi email ya username likho (username: 3-30 letters/numbers, space nahi).');
  if(String(password || '').length < 6) throw new Error('Password kam az kam 6 characters ka rakho.');
  if(password !== password2) throw new Error('Dono password same nahi hain — dobara check karo.');
  if(accountsDb.users.some(u => u.login === login))
    throw new Error('Ye email/username pehle se registered hai — Login karo.');
  const salt = randomSalt();
  const user = {id:newId(), name, login, salt,
    hash: await hashPassword(password, salt),
    createdAt: new Date().toISOString(),
    data:{mailboxes:[], activeId:null, theme: store ? store.theme : 'dark', readIds:{}}};
  accountsDb.users.push(user);
  const moved = migrate ? migrateGuestMails(user) : 0;
  setSession(user.id, remember);
  saveAccounts();
  activateProfile();
  return {user, moved};
}
async function loginAccount(loginRaw, password, remember, migrate){
  const login = normalizeLogin(loginRaw);
  const user = accountsDb.users.find(u => u.login === login);
  if(!user) throw new Error('Ye account nahi mila — pehle Sign up karo, ya email/username check karo.');
  const hash = await hashPassword(String(password || ''), user.salt);
  if(!safeEqual(hash, user.hash)) throw new Error('Password ghalat hai — dobara try karo.');
  const moved = migrate ? migrateGuestMails(user) : 0;
  setSession(user.id, remember);
  saveAccounts();
  activateProfile();
  return {user, moved};
}
function logoutAccount(){
  setSession(null, false);
  activateProfile();
  toast('Logout ho gaya — guest mode on hai. Aap ke mails account mein save hain ✓');
}
async function changePassword(oldPassword, newPassword, newPassword2){
  const user = currentUser();
  if(!user) throw new Error('Pehle login karo.');
  const hash = await hashPassword(String(oldPassword || ''), user.salt);
  if(!safeEqual(hash, user.hash)) throw new Error('Purana password ghalat hai.');
  if(String(newPassword || '').length < 6) throw new Error('Naya password kam az kam 6 characters ka rakho.');
  if(newPassword !== newPassword2) throw new Error('Dono naye password same nahi hain.');
  user.salt = randomSalt();
  user.hash = await hashPassword(newPassword, user.salt);
  saveAccounts();
}
function deleteAccount(){
  const user = currentUser();
  if(!user) return false;
  accountsDb.users = accountsDb.users.filter(u => u.id !== user.id);
  setSession(null, false);
  saveAccounts();
  activateProfile();
  return true;
}
let accountRenderSig = '';
function renderAccount(){
  const user = currentUser();
  const sig = (user ? user.id + '|' + user.name + '|' + user.login : 'guest') + '|' + (store ? store.mailboxes.length : 0);
  if(sig === accountRenderSig && $('accountSummary').innerHTML) return;
  accountRenderSig = sig;
  const btnLabel = $('accountBtnLabel'), avatar = $('accountAvatar');
  const summary = $('accountSummary'), actions = $('accountActions'), badge = $('accountBadge');
  if(user){
    avatar.hidden = false; avatar.textContent = initials(user.name, user.login);
    btnLabel.textContent = user.name;
    badge.textContent = 'LOGIN ✓';
    summary.innerHTML = `<span class="avatar">${esc(initials(user.name, user.login))}</span>
      <div><b>${esc(user.name)}</b><span>${esc(user.login)} · ${store.mailboxes.length} mail(s) is account mein save</span></div>`;
    actions.innerHTML = `
      <button class="btn primary small" type="button" data-account-act="manage">⚙ Account settings</button>
      <button class="btn ghost small" type="button" data-account-act="logout">Logout</button>`;
  }else{
    avatar.hidden = true;
    btnLabel.textContent = '👤 Login / Sign up';
    badge.textContent = 'GUEST';
    summary.innerHTML = `<span class="avatar">👤</span>
      <div><b>Guest mode</b><span>Login karo taake mails aap ke account mein hamesha save rahein.</span></div>`;
    actions.innerHTML = `
      <button class="btn primary small" type="button" data-account-act="login">Login</button>
      <button class="btn ghost small" type="button" data-account-act="signup">Sign up — naya account</button>`;
  }
  actions.querySelectorAll('[data-account-act]').forEach(b => {
    b.onclick = () => {
      const act = b.dataset.accountAct;
      if(act === 'login') openAuth('login');
      else if(act === 'signup') openAuth('signup');
      else if(act === 'manage') openAccountModal();
      else if(act === 'logout') logoutAccount();
    };
  });
}
function updateMigrateRows(){
  const n = guestMailCount();
  [['loginMigrateRow','loginMigrateText'], ['signupMigrateRow','signupMigrateText']].forEach(([row, text]) => {
    $(row).hidden = !n;
    if(n) $(text).textContent = `Mere current guest mails (${n}) is account mein move kar do`;
  });
}
function openAuth(tab){
  updateMigrateRows();
  switchAuthTab(tab || 'login');
  $('authModal').hidden = false;
  document.body.classList.add('modal-open');
  setTimeout(() => $(tab === 'signup' ? 'signupName' : 'loginId').focus(), 60);
}
function closeAuth(){
  $('authModal').hidden = true;
  if($('readerModal').hidden && $('accountModal').hidden) document.body.classList.remove('modal-open');
}
function switchAuthTab(tab){
  const login = tab !== 'signup';
  $('loginForm').hidden = !login;
  $('signupForm').hidden = login;
  $('tabLogin').classList.toggle('active', login);
  $('tabSignup').classList.toggle('active', !login);
  $('authTitle').textContent = login ? '👤 Login' : '👤 Naya account banao';
}
function openAccountModal(){
  const user = currentUser();
  if(!user){ openAuth('login'); return; }
  $('accountModalMeta').textContent = 'Account isi browser/device mein save hai — doosri device par sync nahi hota.';
  $('accountProfile').innerHTML = `<span class="avatar">${esc(initials(user.name, user.login))}</span>
    <div><b>${esc(user.name)}</b><span>${esc(user.login)}</span>
    <span>${store.mailboxes.length} mail(s) save · account bana: ${user.createdAt ? esc(new Date(user.createdAt).toLocaleDateString()) : '—'}</span></div>`;
  $('changePasswordMsg').textContent = '';
  $('accountModal').hidden = false;
  document.body.classList.add('modal-open');
}
function closeAccountModal(){
  $('accountModal').hidden = true;
  if($('readerModal').hidden && $('authModal').hidden) document.body.classList.remove('modal-open');
}

loadAccounts();
store = currentUser() ? normalizeStore(currentUser().data) : loadStore();
if(currentUser()) currentUser().data = JSON.parse(JSON.stringify(store));

/* ---------- Hosts / domains (progressive: UI updates as each host answers) ---------- */
function renderHostStatus(){
  const ids = Object.keys(Providers);
  const checked = ids.filter(id => providerState[id]);
  const online = ids.filter(id => providerState[id] && providerState[id].online);
  const totalDomains = online.reduce((n, id) => n + providerState[id].domains.length, 0);
  const el = $('hostStatus');
  if(checked.length < ids.length){
    el.innerHTML = `<span class="pulse-dot"></span>Checking hosts… ${checked.length}/${ids.length}`;
  }else if(online.length){
    el.innerHTML = `<span class="pulse-dot on"></span><b>${online.length} host${online.length > 1 ? 's' : ''} online</b>&nbsp;· ${totalDomains} domains`;
  }else{
    el.innerHTML = '<span class="pulse-dot off"></span>All hosts offline — retrying soon';
  }
}
function renderProviderSelect(){
  const sel = $('providerSelect');
  const prev = sel.value;
  sel.innerHTML = Object.keys(Providers).map(id => {
    const st = providerState[id];
    const label = !st ? Providers[id].name + ' — checking…'
      : Providers[id].name + (st.online ? ` — online (${st.domains.length} domain${st.domains.length > 1 ? 's' : ''})`
                                         : ' — offline / no domains');
    return `<option value="${id}" ${st && !st.online ? 'disabled' : ''}>${esc(label)}</option>`;
  }).join('');
  const firstOnline = Object.keys(Providers).find(id => providerState[id] && providerState[id].online);
  sel.value = (prev && providerState[prev] && providerState[prev].online) ? prev : (firstOnline || 'tmf');
  renderDomains();
  updateCreateEnabled();
  renderHostCards();
}

/* ---------- Host cards (screenshot-style organized list) ---------- */
function renderHostCards(){
  const grid = $('hostGrid'); if(!grid) return;
  const q = (($('hostSearch') && $('hostSearch').value) || '').trim().toLowerCase();
  const selected = $('providerSelect').value;
  const ids = Object.keys(Providers).filter(id =>
    !q || Providers[id].name.toLowerCase().includes(q) || id.includes(q));
  grid.innerHTML = ids.length ? ids.map(id => {
    const st = providerState[id];
    const online = !!(st && st.online);
    const accounts = store.mailboxes.filter(m => m.provider === id).length;
    const status = !st ? 'Checking…' : online ? '● Online · LIVE' : '○ Offline';
    return `<button type="button" class="host-card ${online ? 'online' : 'offline'} ${id === selected ? 'selected' : ''}"
      data-host="${id}" aria-pressed="${id === selected}">
      <span class="host-name">${esc(Providers[id].name)}</span>
      <span class="host-status-line ${online ? 'on' : 'off'}">${status}</span>
      <span class="host-accounts">${accounts} Account${accounts === 1 ? '' : 's'}${online && st.domains.length > 1 ? ' · ' + st.domains.length + ' domains' : ''}</span>
    </button>`;
  }).join('') : '<p class="hint">Koi host nahi mila — search change karo.</p>';
  grid.querySelectorAll('.host-card').forEach(card => {
    card.addEventListener('click', () => {
      const id = card.dataset.host;
      const st = providerState[id];
      if(st && st.online){
        $('providerSelect').value = id;
        renderDomains(); renderHostCards();
        $('createMsg').textContent = '';
        toast(Providers[id].name + ' select ho gaya ✓ Ab mailbox banao');
      }else{
        toast(Providers[id].name + ' offline hai: ' + ((st && st.error) || Providers[id].note));
      }
    });
  });
}
function renderDomains(){
  const id = $('providerSelect').value || 'tmf';
  const st = providerState[id];
  const sel = $('domainSelect');
  const prev = sel.value;
  if(!st){
    sel.innerHTML = '<option value="">Checking domains…</option>';
    $('providerInfo').innerHTML = `<span class="dot"></span><b>${esc(Providers[id].name)}</b> — checking if this host is online…`;
    return;
  }
  sel.innerHTML = st.domains.length
    ? st.domains.map(d => `<option value="${esc(d)}">@${esc(d)}</option>`).join('')
    : '<option value="">No domain available</option>';
  if(prev && st.domains.includes(prev)) sel.value = prev;
  $('providerInfo').innerHTML =
    `<span class="dot ${st.online ? 'on' : 'off'}"></span><b>${esc(Providers[id].name)}</b> — ` +
    (st.online ? 'online now' : 'offline right now' + (st.error ? ' (' + esc(st.error) + ')' : '')) +
    `<br>${esc(Providers[id].note)}`;
}
function updateCreateEnabled(){
  const anyOnline = Object.keys(Providers).some(id => providerState[id] && providerState[id].online);
  const btn = $('createBtn');
  btn.disabled = !anyOnline;
  btn.querySelector('.btn-label').textContent = anyOnline ? 'Create mailbox' : 'Waiting for a host…';
}
async function checkProviders(){
  renderProviderSelect(); renderHostStatus();
  await Promise.all(Object.keys(Providers).map(async id => {
    try{
      const domains = await Providers[id].domains();
      providerState[id] = {online:true, domains};
    }catch(e){
      providerState[id] = {online:false, domains:[], error:e.message};
    }
    renderProviderSelect(); renderHostStatus(); // progressive update per host
  }));
}

/* ---------- Saved mailboxes ---------- */
function activeMailbox(){ return store.mailboxes.find(m => m.id === store.activeId) || null; }
function fmtCreated(mb){
  const t = mailboxTime(mb);
  if(t === null) return '';
  try{
    return new Date(t).toLocaleDateString(undefined, {day:'numeric', month:'short', year:'numeric'});
  }catch(e){ return ''; }
}
function renderSaved(force){
  const sig = store.activeId + '|' + store.mailboxes.map(m =>
    [m.id, m.order, m.address, m.label, m.unread, m.provider, m.domain, m.createdAt].join(':')).join('|');
  $('savedCount').textContent = store.mailboxes.length;
  if(typeof renderHostCards === 'function' && $('hostGrid')) renderHostCards();
  if(typeof renderAccount === 'function' && $('accountSummary')) renderAccount();
  const totalUnread = store.mailboxes.reduce((n, m) => n + (m.unread || 0), 0);
  const navBadge = $('navSavedBadge');
  navBadge.hidden = !store.mailboxes.length;
  navBadge.textContent = store.mailboxes.length;
  navBadge.title = totalUnread ? totalUnread + ' unread' : store.mailboxes.length + ' mails';
  if(!force && sig === savedRenderSig) return; // avoid flicker every poll
  savedRenderSig = sig;
  const box = $('savedList');
  if(!store.mailboxes.length){
    box.innerHTML = `<div class="empty"><span class="empty-icon">📬</span>
      Abhi koi mail nahi bana.<br>Pehla mailbox banao, wo yahan <b>Mail 1</b> ban kar list mein aa jayega.
      <br><button class="btn primary small empty-create" type="button">＋ Pehla mailbox banao</button></div>`;
    const go = box.querySelector('.empty-create');
    if(go) go.addEventListener('click', () => setView('create'));
    return;
  }
  // Newest created mail sab se upar, number = creation sequence
  // (pehla bana = 1 neeche, doosra = 2 us ke upar, teesra = 3 sab se upar…)
  const newestFirst = store.mailboxes.slice().reverse();
  box.innerHTML = newestFirst.map(mb => {
    const num = mb.order || (store.mailboxes.indexOf(mb) + 1);
    return `
    <div class="saved-item mail-item ${mb.id === store.activeId ? 'active' : ''}" data-id="${esc(mb.id)}" data-number="${num}" tabindex="0" role="button"
         aria-label="Open Mail ${num}: ${esc(mb.address)}" title="Click karo — is mail ka mailbox khulega">
      <span class="mail-number" aria-hidden="true">${num}</span>
      <div class="saved-main">
        <div class="addr">${mb.label ? esc(mb.label) + ' · ' : ''}${esc(mb.address)}</div>
        <div class="meta"><span>Mail ${num}</span><span>${esc(Providers[mb.provider].name)}</span><span>@${esc(mb.domain)}</span>
        ${fmtCreated(mb) ? `<span>${esc(fmtCreated(mb))}</span>` : ''}
        ${mb.unread ? `<span class="new-badge">${mb.unread} new</span>` : ''}
        ${mb.id === store.activeId ? '<span class="open-tag">Khula hai</span>' : ''}</div>
      </div>
      <span class="saved-chevron" aria-hidden="true">›</span>
    </div>`;
  }).join('');
  box.querySelectorAll('.saved-item').forEach(el => {
    const mb = store.mailboxes.find(m => m.id === el.dataset.id);
    if(!mb) return;
    el.addEventListener('click', () => switchMailbox(mb.id));
    el.addEventListener('keydown', ev => {
      if((ev.key === 'Enter' || ev.key === ' ') && ev.target === el){ ev.preventDefault(); switchMailbox(mb.id); }
    });
  });
}
function renameActiveMailbox(){
  const mb = activeMailbox(); if(!mb) return;
  const label = prompt('Name for this mailbox (e.g. Facebook, Game, Shop):', mb.label || '');
  if(label !== null){ mb.label = label.trim().slice(0, 60); saveStore(); renderSaved(true); renderActive(); }
}
function deleteActiveMailbox(){
  const mb = activeMailbox(); if(!mb) return;
  const num = mb.order || (store.mailboxes.indexOf(mb) + 1);
  if(!confirm('Delete Mail ' + num + ' (' + mb.address + ')?\nIt will be removed from this browser and the list will renumber.')) return;
  store.mailboxes = store.mailboxes.filter(m => m.id !== mb.id);
  sortMailboxes(store.mailboxes); // clean renumbering by creation order, newest still on top
  Object.keys(store.readIds).forEach(k => { if(k.startsWith(mb.id + ':')) delete store.readIds[k]; });
  const next = store.mailboxes[store.mailboxes.length - 1] || null; // newest remaining
  store.activeId = next ? next.id : null;
  clearInboxState();
  saveStore(); renderSaved(true); renderActive();
  setView('mails'); // wapas sirf Mails list par
  toast('Mailbox deleted — list renumbered');
}
function showMailboxView(){
  setView('mailbox'); // Mailbox screen: address, copy, QR, OTP, inbox — sab yahan
}
function switchMailbox(id){
  if(store.activeId === id){
    showMailboxView();
    refreshInbox();
    return;
  }
  store.activeId = id;
  saveStore();
  clearInboxState();           // never show the previous mailbox's mail/OTP
  renderSaved(true); renderActive();
  showInboxSkeleton();
  showMailboxView();           // usi mail ka mailbox/inbox foran samne
  refreshInbox();              // aur mail abhi check karo
}
function clearInboxState(){
  refreshSeq++;                // invalidate any in-flight refresh
  messages = []; messagesForId = null; currentReader = null;
  $('otpCard').hidden = true; $('linkCard').hidden = true;
  $('unreadBadge').hidden = true; $('markReadBtn').hidden = true;
  $('qrBox').hidden = true; $('qrBtn').setAttribute('aria-expanded', 'false');
  inboxRenderSig = '';
}
function renderActive(){
  const mb = activeMailbox();
  $('activeAddress').textContent = mb ? mb.address : 'No mailbox yet — create one';
  $('activeMeta').textContent = mb
    ? 'Mail ' + (mb.order || (store.mailboxes.indexOf(mb) + 1)) + ' · ' + (mb.label ? mb.label + ' · ' : '') + Providers[mb.provider].name + (currentUser() ? ' · ' + currentUser().name + ' ke account mein save' : ' · guest mode mein save — login karo taake account mein save rahe')
    : 'Create screen se pehle mailbox banao, phir wo yahan khulega.';
  $('copyBtn').disabled = $('qrBtn').disabled = $('refreshBtn').disabled =
    $('renameBtn').disabled = $('deleteMailboxBtn').disabled = !mb;
  $('startCreateBtn').hidden = !!mb;
  if(!mb){
    $('pollInfo').textContent = '';
    $('inboxList').innerHTML =
      '<div class="empty"><span class="empty-icon">📭</span>Create a mailbox, then use the address anywhere.<br>OTP emails will appear here automatically.</div>';
  }
}
function showInboxSkeleton(){
  $('inboxList').innerHTML = '<div class="skeleton" aria-label="Loading inbox"><div class="skel"></div><div class="skel"></div><div class="skel"></div></div>';
}

/* ---------- Inbox (race-safe) ---------- */
function isRead(mb, msg){ return !!store.readIds[mb.id + ':' + msg.id]; }
async function refreshInbox(silent){
  const mb = activeMailbox();
  if(!mb){ renderActive(); return; }
  if(refreshing && silent) return;      // polls never stack up
  const seq = ++refreshSeq;
  refreshing = true;
  if(!silent) $('pollInfo').textContent = 'Checking…';
  try{
    const list = await Providers[mb.provider].list(mb);
    if(seq !== refreshSeq || store.activeId !== mb.id) return; // switched meanwhile: drop stale result
    list.sort((a, b) => msgTime(b) - msgTime(a));
    const firstLoad = messagesForId !== mb.id;
    const known = new Set(messages.map(m => m.id));
    const arrived = firstLoad ? [] : list.filter(m => !known.has(m.id));
    messages = list; messagesForId = mb.id;
    mb.unread = list.filter(m => !isRead(mb, m)).length;
    saveStore(); renderSaved(); renderInbox();
    $('pollInfo').textContent = 'Auto-checks every 8s · last ' +
      new Date().toLocaleTimeString([], {hour:'2-digit', minute:'2-digit', second:'2-digit'});
    if(arrived.length){
      const withCode = arrived.map(m => extractCodes(m.subject + '\n' + m.text)[0]).find(Boolean);
      toast(withCode ? '🔑 OTP arrived: ' + withCode : '📩 New email arrived!');
      if(navigator.vibrate) navigator.vibrate(120);
    }
  }catch(e){
    if(seq !== refreshSeq || store.activeId !== mb.id) return;
    $('pollInfo').textContent = '⚠ Inbox check failed: ' + e.message + ' (auto-retrying)';
    if(messagesForId !== mb.id){
      $('inboxList').innerHTML =
        '<div class="empty"><span class="empty-icon">⚠️</span>Could not load this inbox.<br>' +
        esc(e.message) + '<br><br><button class="btn primary small" id="retryBtn" type="button">↻ Try again</button></div>';
      const rb = $('retryBtn'); if(rb) rb.onclick = () => { showInboxSkeleton(); refreshInbox(); };
    }
  } finally {
    if(seq === refreshSeq) refreshing = false;
  }
}
function renderInbox(){
  const mb = activeMailbox();
  const q = ($('searchInput').value || '').trim().toLowerCase();
  $('searchClear').hidden = !q;
  const shown = messages.filter(m => !q || (m.from + ' ' + m.subject + ' ' + m.text).toLowerCase().includes(q));
  const unread = mb ? messages.filter(m => !isRead(mb, m)).length : 0;
  $('unreadBadge').hidden = !unread;
  $('unreadBadge').textContent = unread + ' new';
  $('markReadBtn').hidden = !unread;
  renderOtpBanner();
  const sig = (mb ? mb.id : '') + '|' + q + '|' +
    shown.map(m => m.id + (mb && isRead(mb, m) ? 'r' : 'u')).join(',');
  if(sig === inboxRenderSig) return;   // no DOM churn when nothing changed
  inboxRenderSig = sig;
  if(!shown.length){
    $('inboxList').innerHTML = q
      ? '<div class="empty"><span class="empty-icon">🔍</span>No mail matches “' + esc(q) + '”.</div>'
      : '<div class="empty"><span class="empty-icon">📭</span>No email yet.<br>Use this address for signup, then wait a few seconds —<br>OTP mail will show here automatically.</div>';
    return;
  }
  $('inboxList').innerHTML = shown.map(m => {
    const codes = extractCodes(m.subject + '\n' + m.text);
    return `<button class="mail-item ${mb && !isRead(mb, m) ? 'unread' : ''}" data-id="${esc(m.id)}" type="button">
      <span class="avatar" aria-hidden="true">${esc((m.from || '?').trim().charAt(0).toUpperCase() || '?')}</span>
      <span class="mail-body"><span class="from">${esc(m.from)}</span>${codes.length ? `<span class="code-chip">${esc(codes[0])}</span>` : ''}
      <span class="subj" style="display:block">${esc(m.subject)}</span>
      <span class="prev" style="display:block">${esc((m.text || '').replace(/\s+/g, ' ').slice(0, 140))}</span></span>
      <span class="when">${esc(formatDate(m.date))}</span>
    </button>`;
  }).join('');
  $('inboxList').querySelectorAll('.mail-item').forEach(el =>
    el.addEventListener('click', () => openMessage(el.dataset.id)));
}
function renderOtpBanner(){
  let best = null;
  for(const m of messages){           // messages are newest-first
    const codes = extractCodes(m.subject + '\n' + m.text);
    if(codes.length){
      best = {code: codes[0], from: m.from, subject: m.subject, date: m.date,
              links: extractLinks(m.text + ' ' + stripHtml(m.html))};
      break;
    }
  }
  if(best){
    $('otpCard').hidden = false;
    $('otpCode').textContent = best.code;
    $('otpFrom').textContent = 'From ' + best.from + (best.date ? ' · ' + formatDate(best.date) : '');
    $('copyOtpBtn').onclick = () => copyText(best.code, 'OTP copied ✓');
  }else{
    $('otpCard').hidden = true;
  }
  const links = best ? best.links : [];
  if(links.length){
    $('linkCard').hidden = false;
    $('linkCard').innerHTML = '<span class="label">🔗 Verification link</span>' +
      links.map(u => `<a class="btn ghost small" href="${esc(u)}" target="_blank" rel="noopener noreferrer">Open link ↗</a>`).join('');
  }else{
    $('linkCard').hidden = true;
  }
}
function openMessage(id){
  const mb = activeMailbox();
  const m = messages.find(x => x.id === id);
  if(!m || !mb) return;
  currentReader = m;
  store.readIds[mb.id + ':' + m.id] = 1;
  mb.unread = messages.filter(x => !isRead(mb, x)).length;
  saveStore(); renderSaved(); renderInbox();
  $('readerSubject').textContent = m.subject;
  $('readerMeta').textContent = 'From ' + m.from + (m.date ? ' · ' + formatDate(m.date) : '') + ' · to ' + mb.address;
  const codes = extractCodes(m.subject + '\n' + m.text);
  const links = extractLinks(m.text + ' ' + stripHtml(m.html));
  $('readerOtp').innerHTML =
    (codes.length ? `<div class="reader-otp"><span class="otp-code">${esc(codes[0])}</span>
      <button class="btn primary" id="readerCopyOtp" type="button">Copy OTP</button></div>` : '') +
    (links.length ? '<div class="row wrap">' + links.map(u =>
      `<a class="btn ghost small" href="${esc(u)}" target="_blank" rel="noopener noreferrer">Open verification link ↗</a>`).join('') + '</div>' : '');
  const rc = $('readerCopyOtp');
  if(rc) rc.onclick = () => copyText(codes[0], 'OTP copied ✓');
  $('readerText').textContent = m.text || '(empty message)';
  setReaderView(m.html ? 'html' : 'text', m);
  $('readerModal').hidden = false;
  document.body.classList.add('modal-open');
  $('readerClose').focus();
}
function setReaderView(view, m){
  const hasHtml = !!(m && m.html);
  const showHtml = view === 'html' && hasHtml;
  $('readerText').hidden = showHtml;
  $('readerHtml').hidden = !showHtml;
  $('readerTextBtn').classList.toggle('active', !showHtml);
  $('readerHtmlBtn').classList.toggle('active', showHtml);
  $('readerHtmlBtn').disabled = !hasHtml;
  $('readerHtmlBtn').title = hasHtml ? '' : 'This email has no HTML version';
  if(showHtml && $('readerHtml').dataset.forId !== m.id){
    $('readerHtml').srcdoc = m.html;
    $('readerHtml').dataset.forId = m.id;
  }
}

/* ---------- Create ---------- */
function cleanUsername(raw){
  return String(raw || '').trim().toLowerCase().split('@')[0]
    .replace(/[^a-z0-9._-]/g, '').replace(/^[._-]+|[._-]+$/g, '').slice(0, 30);
}
async function createMailbox(){
  const providerId = $('providerSelect').value;
  const domain = $('domainSelect').value;
  const msg = $('createMsg');
  const typed = $('usernameInput').value;
  let username = cleanUsername(typed);
  if(typed.trim() && username.length < 3){
    msg.className = 'msg err';
    msg.textContent = 'Username is too short — use at least 3 letters/numbers, or leave it empty for a random one.';
    $('usernameInput').focus();
    return;
  }
  if(!username) username = randUser();
  if(!domain || !providerState[providerId] || !providerState[providerId].online){
    msg.className = 'msg err';
    msg.textContent = 'This host is offline right now. Choose an online host.';
    return;
  }
  const existing = store.mailboxes.find(m => m.provider === providerId &&
    m.address === username + '@' + domain);
  if(existing){
    msg.className = 'msg ok';
    msg.textContent = 'This mailbox is already saved — opened it for you ✓';
    switchMailbox(existing.id);
    return;
  }
  const btn = $('createBtn');
  btn.disabled = true;
  btn.querySelector('.spinner').hidden = false;
  btn.querySelector('.btn-label').textContent = 'Creating…';
  msg.className = 'msg'; msg.textContent = 'Creating mailbox on ' + Providers[providerId].name + '…';
  try{
    const created = await Providers[providerId].create(username, domain);
    const dup = store.mailboxes.find(m => m.provider === providerId && m.address === created.address);
    if(dup){
      msg.className = 'msg ok';
      msg.textContent = 'This mailbox is already saved — opened it for you ✓';
      switchMailbox(dup.id);
      return;
    }
    const mb = Object.assign({id: newId(), provider: providerId, label:'', unread:0,
      createdAt: new Date().toISOString()}, created);
    delete mb.existingCount;
    mb.order = store.mailboxes.length + 1; // new mail = next number, Mails list mein sab se upar
    store.mailboxes.push(mb);
    sortMailboxes(store.mailboxes);
    store.activeId = mb.id;
    saveStore();
    clearInboxState();
    renderSaved(true); renderActive(); showInboxSkeleton();
    if(created.existingCount > 0){
      msg.className = 'msg warn';
      msg.textContent = '⚠ ' + mb.address + ' already had ' + created.existingCount +
        ' old email(s) — someone may know this address. A random username is safer.';
    }else{
      msg.className = 'msg ok';
      msg.textContent = '✓ Mail ' + mb.order + ' created and saved: ' + mb.address;
    }
    $('usernameInput').value = '';
    $('usernameHint').hidden = true;
    setView('mailbox');
    refreshInbox();
    copyText(mb.address, 'New address copied ✓');
  }catch(e){
    msg.className = 'msg err';
    msg.textContent = 'Could not create mailbox: ' + e.message + '. Try another username or host.';
  } finally {
    btn.querySelector('.spinner').hidden = true;
    updateCreateEnabled();
  }
}

/* ---------- Saved counts (light + gentle) ---------- */
let checkingSaved = false;
async function checkSavedCounts(){
  if(checkingSaved) return;
  checkingSaved = true;
  try{
    for(const mb of store.mailboxes){
      if(mb.id === store.activeId) continue;
      try{
        const list = await Providers[mb.provider].list(mb, {light:true});
        mb.unread = list.filter(m => !isRead(mb, m)).length;
      }catch(e){ /* keep old count */ }
      await new Promise(r => setTimeout(r, 1500));
    }
    saveStore(); renderSaved();
  } finally { checkingSaved = false; }
}

/* ---------- Backup ---------- */
function exportBackup(){
  if(!store.mailboxes.length){ toast('Abhi koi mail nahi bana — export karne ko kuch nahi'); return; }
  const blob = new Blob([JSON.stringify(
    {app:'muhib-temp-mail', version:4, exportedAt:new Date().toISOString(),
     account: currentUser() ? {name:currentUser().name, login:currentUser().login} : null,
     mailboxes: store.mailboxes},
    null, 2)], {type:'application/json'});
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'muhib-temp-mail-backup' + (currentUser() ? '-' + currentUser().login.replace(/[^a-z0-9]+/gi,'-') : '-guest') + '.json';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  toast('Backup downloaded ✓ Keep it private — it can open your mailboxes.');
}
async function importBackup(file){
  try{
    const data = JSON.parse(await file.text());
    const list = Array.isArray(data) ? data : data.mailboxes;
    if(!Array.isArray(list)) throw new Error('bad file');
    let added = 0;
    const incoming = [];
    for(const raw of list){
      const mb = sanitizeMailbox(raw);
      if(!mb) continue;
      if(store.mailboxes.some(m => m.address === mb.address && m.provider === mb.provider)) continue;
      if(incoming.some(m => m.address === mb.address && m.provider === mb.provider)) continue;
      mb.id = newId();               // never trust imported ids (collisions)
      incoming.push(mb);
      added++;
    }
    sortMailboxes(incoming);         // backup ke andar ki tarteeb (order/date)
    incoming.forEach(mb => { mb.order = store.mailboxes.length + 1; store.mailboxes.push(mb); });
    sortMailboxes(store.mailboxes);
    if(!store.activeId && store.mailboxes.length) store.activeId = store.mailboxes[0].id;
    saveStore(); renderSaved(true); renderActive(); refreshInbox();
    if(added) setView('mails');
    toast(added ? `Imported ${added} mailbox(es) ✓` : 'No new mailbox in that backup');
  }catch(e){ toast('Import failed: file is not a valid backup'); }
}

/* ---------- Separate screens (ALL widths: desktop top tabs + mobile bottom nav) ----------
   Ek waqt mein sirf ek screen: Create / Mails (sirf list) / Mailbox.
   JS hidden attribute bhi set karta hai taake purani cached CSS ho tab bhi screens alag rahein. */
function setView(view){
  if(view === 'inbox') view = 'mailbox';   // purane naam
  if(view === 'saved') view = 'mails';
  if(!['create','mails','mailbox'].includes(view)) view = 'create';
  document.body.dataset.view = view;
  const show = {
    create:  ['sidePanel','accountCard','createCard','goodCard'],
    mails:   ['sidePanel','savedCard'],
    mailbox: ['mainPanel']
  }[view];
  ['sidePanel','accountCard','createCard','goodCard','savedCard','mainPanel'].forEach(id => {
    const el = $(id); if(el) el.hidden = !show.includes(id);
  });
  document.querySelectorAll('.view-nav button').forEach(b => {
    const on = b.dataset.view === view;
    b.classList.toggle('active', on);
    if(on) b.setAttribute('aria-current','page'); else b.removeAttribute('aria-current');
  });
  window.scrollTo({top:0, behavior:'smooth'});
}
document.querySelectorAll('.view-nav button').forEach(b =>
  b.addEventListener('click', () => setView(b.dataset.view)));

/* ---------- Wire up ---------- */
function applyTheme(){
  document.documentElement.dataset.theme = store.theme;
  $('themeBtn').textContent = store.theme === 'dark' ? '☀️' : '🌙';
  document.querySelector('meta[name="theme-color"]')
    .setAttribute('content', store.theme === 'dark' ? '#0b1020' : '#e9edfb');
}
$('themeBtn').onclick = () => {
  store.theme = store.theme === 'dark' ? 'light' : 'dark';
  saveStore(); applyTheme();
};
$('providerSelect').onchange = () => { renderDomains(); renderHostCards(); $('createMsg').textContent = ''; };
if($('hostSearch')) $('hostSearch').addEventListener('input', renderHostCards);
$('randomBtn').onclick = () => { $('usernameInput').value = randUser(); $('usernameHint').hidden = true; };
$('createBtn').onclick = createMailbox;
$('usernameInput').addEventListener('keydown', e => { if(e.key === 'Enter') createMailbox(); });
$('usernameInput').addEventListener('input', e => {
  const cleaned = cleanUsername(e.target.value);
  const hint = $('usernameHint');
  if(e.target.value.trim() && cleaned !== e.target.value.trim().toLowerCase()){
    hint.hidden = false;
    hint.textContent = 'Will be created as: ' + (cleaned || '(random)');
  }else hint.hidden = true;
});
$('startCreateBtn').onclick = () => setView('create');
$('backToMailsBtn').onclick = () => setView('mails');
$('goCreateBtn').onclick = () => setView('create');
$('renameBtn').onclick = renameActiveMailbox;
$('deleteMailboxBtn').onclick = deleteActiveMailbox;
$('copyBtn').onclick = () => { const mb = activeMailbox(); if(mb) copyText(mb.address, 'Address copied ✓'); };
$('refreshBtn').onclick = () => refreshInbox();
$('qrBtn').onclick = () => {
  const mb = activeMailbox(); if(!mb) return;
  const box = $('qrBox');
  if(box.hidden){
    const holder = $('qrImg');
    holder.innerHTML = '';
    try{
      new QRCode(holder, {text: mb.address, width:160, height:160,
        colorDark:'#111827', colorLight:'#ffffff', correctLevel: QRCode.CorrectLevel.M});
    }catch(e){
      holder.textContent = mb.address;
    }
    box.hidden = false;
    $('qrBtn').setAttribute('aria-expanded', 'true');
  }else{
    box.hidden = true;
    $('qrBtn').setAttribute('aria-expanded', 'false');
  }
};
$('searchInput').addEventListener('input', renderInbox);
$('searchClear').onclick = () => { $('searchInput').value = ''; renderInbox(); $('searchInput').focus(); };
$('markReadBtn').onclick = () => {
  const mb = activeMailbox(); if(!mb) return;
  messages.forEach(m => { store.readIds[mb.id + ':' + m.id] = 1; });
  mb.unread = 0;
  saveStore(); renderSaved(); renderInbox();
  toast('All mail marked as read ✓');
};
$('exportBtn').onclick = exportBackup;
$('importFile').addEventListener('change', e => {
  if(e.target.files[0]) importBackup(e.target.files[0]);
  e.target.value = '';
});
function closeReader(){ $('readerModal').hidden = true; document.body.classList.remove('modal-open'); currentReader = null; }
$('readerClose').onclick = closeReader;
$('readerModal').addEventListener('click', e => { if(e.target === $('readerModal')) closeReader(); });
document.addEventListener('keydown', e => {
  if(e.key === 'Escape' && !$('readerModal').hidden) closeReader();
});
$('readerTextBtn').onclick = () => setReaderView('text', currentReader);
$('readerHtmlBtn').onclick = () => setReaderView('html', currentReader);
$('readerDeleteBtn').onclick = async () => {
  const mb = activeMailbox();
  if(!mb || !currentReader) return;
  if(!confirm('Delete this message?')) return;
  const btn = $('readerDeleteBtn');
  btn.disabled = true; btn.textContent = 'Deleting…';
  try{
    await Providers[mb.provider].remove(mb, currentReader.id);
    messages = messages.filter(m => m.id !== currentReader.id);
    mb.unread = messages.filter(m => !isRead(mb, m)).length;
    saveStore(); renderSaved();
    closeReader();
    inboxRenderSig = ''; renderInbox();
    toast('Message deleted ✓');
  }catch(e){
    toast('Delete failed: ' + e.message);
  } finally {
    btn.disabled = false; btn.textContent = '🗑 Delete';
  }
};


/* ---------- Auth wiring ---------- */
$('accountBtn').onclick = () => { if(currentUser()) openAccountModal(); else openAuth('login'); };
$('authClose').onclick = closeAuth;
$('accountClose').onclick = closeAccountModal;
$('authModal').addEventListener('click', e => { if(e.target === $('authModal')) closeAuth(); });
$('accountModal').addEventListener('click', e => { if(e.target === $('accountModal')) closeAccountModal(); });
$('tabLogin').onclick = () => switchAuthTab('login');
$('tabSignup').onclick = () => switchAuthTab('signup');
$('guestBtn').onclick = () => { closeAuth(); toast('Guest mode on hai — mails isi browser mein save rahenge'); };
$('loginForm').addEventListener('submit', async e => {
  e.preventDefault();
  const msg = $('loginMsg'); msg.className = 'msg'; msg.textContent = 'Login ho raha hai…';
  try{
    const {user, moved} = await loginAccount($('loginId').value, $('loginPassword').value,
      $('loginRemember').checked, $('loginMigrate').checked);
    $('loginPassword').value = '';
    closeAuth();
    toast('Welcome back, ' + user.name + ' ✓' + (moved ? ' ' + moved + ' guest mail(s) account mein move ho gaye.' : ''));
  }catch(err){ msg.className = 'msg err'; msg.textContent = err.message; }
});
$('signupForm').addEventListener('submit', async e => {
  e.preventDefault();
  const msg = $('signupMsg'); msg.className = 'msg'; msg.textContent = 'Account ban raha hai…';
  try{
    const {user, moved} = await signupAccount($('signupName').value, $('signupId').value,
      $('signupPassword').value, $('signupPassword2').value,
      $('signupRemember').checked, $('signupMigrate').checked);
    $('signupPassword').value = $('signupPassword2').value = '';
    closeAuth();
    toast('Account ban gaya, ' + user.name + ' ✓ Aap ke mails ab is account mein save rahenge.' +
      (moved ? ' ' + moved + ' guest mail(s) move ho gaye.' : ''));
  }catch(err){ msg.className = 'msg err'; msg.textContent = err.message; }
});
$('changePasswordForm').addEventListener('submit', async e => {
  e.preventDefault();
  const msg = $('changePasswordMsg'); msg.className = 'msg'; msg.textContent = 'Change ho raha hai…';
  try{
    await changePassword($('oldPassword').value, $('newPassword').value, $('newPassword2').value);
    $('oldPassword').value = $('newPassword').value = $('newPassword2').value = '';
    msg.className = 'msg ok'; msg.textContent = '✓ Password change ho gaya.';
    toast('Password change ho gaya ✓');
  }catch(err){ msg.className = 'msg err'; msg.textContent = err.message; }
});
$('logoutBtn').onclick = () => { closeAccountModal(); logoutAccount(); };
$('accountExportBtn').onclick = exportBackup;
$('deleteAccountBtn').onclick = () => {
  const user = currentUser(); if(!user) return;
  if(!confirm('Account "' + user.login + '" delete kar dein?\nIs account ke saare saved mails (' +
      store.mailboxes.length + ') is browser se delete ho jayenge. Ye wapas nahi aayega.')) return;
  if(!confirm('Pakka delete karna hai? Pehle backup export kar lena behtar hai.')) return;
  closeAccountModal();
  deleteAccount();
  toast('Account delete ho gaya — guest mode on hai');
};
document.addEventListener('keydown', e => {
  if(e.key !== 'Escape') return;
  if(!$('authModal').hidden) closeAuth();
  if(!$('accountModal').hidden) closeAccountModal();
});

/* Public API (future backend/Firebase/Supabase can replace the storage layer behind these) */
window.MuhibTempMail = {signupAccount, loginAccount, logoutAccount, changePassword,
  deleteAccount, currentUser, openAuth, openAccountModal,
  get store(){ return store; }, saveStore, renderSaved, renderActive};

/* ---------- Boot ---------- */
applyTheme();
renderAccount();
setView('create');
renderSaved(true);
renderActive();
if(activeMailbox()) showInboxSkeleton();
checkProviders().then(() => refreshInbox());
setInterval(() => { if(!document.hidden && activeMailbox()) refreshInbox(true); }, 8000);
setInterval(() => { if(!document.hidden) checkSavedCounts(); }, 120000);
setInterval(() => { if(!document.hidden) checkProviders(); }, 300000); // hosts may come back
document.addEventListener('visibilitychange', () => {
  if(!document.hidden && activeMailbox()) refreshInbox(true);
});
window.addEventListener('online', () => { checkProviders(); refreshInbox(true); });

/* QRCode for JavaScript — MIT License, Copyright (c) 2012 davidshimjs.
   Inlined so QR codes are generated locally (address never leaves the device). */
var QRCode;!function(){function a(a){this.mode=c.MODE_8BIT_BYTE,this.data=a,this.parsedData=[];for(var b=[],d=0,e=this.data.length;e>d;d++){var f=this.data.charCodeAt(d);f>65536?(b[0]=240|(1835008&f)>>>18,b[1]=128|(258048&f)>>>12,b[2]=128|(4032&f)>>>6,b[3]=128|63&f):f>2048?(b[0]=224|(61440&f)>>>12,b[1]=128|(4032&f)>>>6,b[2]=128|63&f):f>128?(b[0]=192|(1984&f)>>>6,b[1]=128|63&f):b[0]=f,this.parsedData=this.parsedData.concat(b)}this.parsedData.length!=this.data.length&&(this.parsedData.unshift(191),this.parsedData.unshift(187),this.parsedData.unshift(239))}function b(a,b){this.typeNumber=a,this.errorCorrectLevel=b,this.modules=null,this.moduleCount=0,this.dataCache=null,this.dataList=[]}function i(a,b){if(void 0==a.length)throw new Error(a.length+"/"+b);for(var c=0;c<a.length&&0==a[c];)c++;this.num=new Array(a.length-c+b);for(var d=0;d<a.length-c;d++)this.num[d]=a[d+c]}function j(a,b){this.totalCount=a,this.dataCount=b}function k(){this.buffer=[],this.length=0}function m(){return"undefined"!=typeof CanvasRenderingContext2D}function n(){var a=!1,b=navigator.userAgent;return/android/i.test(b)&&(a=!0,aMat=b.toString().match(/android ([0-9]\.[0-9])/i),aMat&&aMat[1]&&(a=parseFloat(aMat[1]))),a}function r(a,b){for(var c=1,e=s(a),f=0,g=l.length;g>=f;f++){var h=0;switch(b){case d.L:h=l[f][0];break;case d.M:h=l[f][1];break;case d.Q:h=l[f][2];break;case d.H:h=l[f][3]}if(h>=e)break;c++}if(c>l.length)throw new Error("Too long data");return c}function s(a){var b=encodeURI(a).toString().replace(/\%[0-9a-fA-F]{2}/g,"a");return b.length+(b.length!=a?3:0)}a.prototype={getLength:function(){return this.parsedData.length},write:function(a){for(var b=0,c=this.parsedData.length;c>b;b++)a.put(this.parsedData[b],8)}},b.prototype={addData:function(b){var c=new a(b);this.dataList.push(c),this.dataCache=null},isDark:function(a,b){if(0>a||this.moduleCount<=a||0>b||this.moduleCount<=b)throw new Error(a+","+b);return this.modules[a][b]},getModuleCount:function(){return this.moduleCount},make:function(){this.makeImpl(!1,this.getBestMaskPattern())},makeImpl:function(a,c){this.moduleCount=4*this.typeNumber+17,this.modules=new Array(this.moduleCount);for(var d=0;d<this.moduleCount;d++){this.modules[d]=new Array(this.moduleCount);for(var e=0;e<this.moduleCount;e++)this.modules[d][e]=null}this.setupPositionProbePattern(0,0),this.setupPositionProbePattern(this.moduleCount-7,0),this.setupPositionProbePattern(0,this.moduleCount-7),this.setupPositionAdjustPattern(),this.setupTimingPattern(),this.setupTypeInfo(a,c),this.typeNumber>=7&&this.setupTypeNumber(a),null==this.dataCache&&(this.dataCache=b.createData(this.typeNumber,this.errorCorrectLevel,this.dataList)),this.mapData(this.dataCache,c)},setupPositionProbePattern:function(a,b){for(var c=-1;7>=c;c++)if(!(-1>=a+c||this.moduleCount<=a+c))for(var d=-1;7>=d;d++)-1>=b+d||this.moduleCount<=b+d||(this.modules[a+c][b+d]=c>=0&&6>=c&&(0==d||6==d)||d>=0&&6>=d&&(0==c||6==c)||c>=2&&4>=c&&d>=2&&4>=d?!0:!1)},getBestMaskPattern:function(){for(var a=0,b=0,c=0;8>c;c++){this.makeImpl(!0,c);var d=f.getLostPoint(this);(0==c||a>d)&&(a=d,b=c)}return b},createMovieClip:function(a,b,c){var d=a.createEmptyMovieClip(b,c),e=1;this.make();for(var f=0;f<this.modules.length;f++)for(var g=f*e,h=0;h<this.modules[f].length;h++){var i=h*e,j=this.modules[f][h];j&&(d.beginFill(0,100),d.moveTo(i,g),d.lineTo(i+e,g),d.lineTo(i+e,g+e),d.lineTo(i,g+e),d.endFill())}return d},setupTimingPattern:function(){for(var a=8;a<this.moduleCount-8;a++)null==this.modules[a][6]&&(this.modules[a][6]=0==a%2);for(var b=8;b<this.moduleCount-8;b++)null==this.modules[6][b]&&(this.modules[6][b]=0==b%2)},setupPositionAdjustPattern:function(){for(var a=f.getPatternPosition(this.typeNumber),b=0;b<a.length;b++)for(var c=0;c<a.length;c++){var d=a[b],e=a[c];if(null==this.modules[d][e])for(var g=-2;2>=g;g++)for(var h=-2;2>=h;h++)this.modules[d+g][e+h]=-2==g||2==g||-2==h||2==h||0==g&&0==h?!0:!1}},setupTypeNumber:function(a){for(var b=f.getBCHTypeNumber(this.typeNumber),c=0;18>c;c++){var d=!a&&1==(1&b>>c);this.modules[Math.floor(c/3)][c%3+this.moduleCount-8-3]=d}for(var c=0;18>c;c++){var d=!a&&1==(1&b>>c);this.modules[c%3+this.moduleCount-8-3][Math.floor(c/3)]=d}},setupTypeInfo:function(a,b){for(var c=this.errorCorrectLevel<<3|b,d=f.getBCHTypeInfo(c),e=0;15>e;e++){var g=!a&&1==(1&d>>e);6>e?this.modules[e][8]=g:8>e?this.modules[e+1][8]=g:this.modules[this.moduleCount-15+e][8]=g}for(var e=0;15>e;e++){var g=!a&&1==(1&d>>e);8>e?this.modules[8][this.moduleCount-e-1]=g:9>e?this.modules[8][15-e-1+1]=g:this.modules[8][15-e-1]=g}this.modules[this.moduleCount-8][8]=!a},mapData:function(a,b){for(var c=-1,d=this.moduleCount-1,e=7,g=0,h=this.moduleCount-1;h>0;h-=2)for(6==h&&h--;;){for(var i=0;2>i;i++)if(null==this.modules[d][h-i]){var j=!1;g<a.length&&(j=1==(1&a[g]>>>e));var k=f.getMask(b,d,h-i);k&&(j=!j),this.modules[d][h-i]=j,e--,-1==e&&(g++,e=7)}if(d+=c,0>d||this.moduleCount<=d){d-=c,c=-c;break}}}},b.PAD0=236,b.PAD1=17,b.createData=function(a,c,d){for(var e=j.getRSBlocks(a,c),g=new k,h=0;h<d.length;h++){var i=d[h];g.put(i.mode,4),g.put(i.getLength(),f.getLengthInBits(i.mode,a)),i.write(g)}for(var l=0,h=0;h<e.length;h++)l+=e[h].dataCount;if(g.getLengthInBits()>8*l)throw new Error("code length overflow. ("+g.getLengthInBits()+">"+8*l+")");for(g.getLengthInBits()+4<=8*l&&g.put(0,4);0!=g.getLengthInBits()%8;)g.putBit(!1);for(;;){if(g.getLengthInBits()>=8*l)break;if(g.put(b.PAD0,8),g.getLengthInBits()>=8*l)break;g.put(b.PAD1,8)}return b.createBytes(g,e)},b.createBytes=function(a,b){for(var c=0,d=0,e=0,g=new Array(b.length),h=new Array(b.length),j=0;j<b.length;j++){var k=b[j].dataCount,l=b[j].totalCount-k;d=Math.max(d,k),e=Math.max(e,l),g[j]=new Array(k);for(var m=0;m<g[j].length;m++)g[j][m]=255&a.buffer[m+c];c+=k;var n=f.getErrorCorrectPolynomial(l),o=new i(g[j],n.getLength()-1),p=o.mod(n);h[j]=new Array(n.getLength()-1);for(var m=0;m<h[j].length;m++){var q=m+p.getLength()-h[j].length;h[j][m]=q>=0?p.get(q):0}}for(var r=0,m=0;m<b.length;m++)r+=b[m].totalCount;for(var s=new Array(r),t=0,m=0;d>m;m++)for(var j=0;j<b.length;j++)m<g[j].length&&(s[t++]=g[j][m]);for(var m=0;e>m;m++)for(var j=0;j<b.length;j++)m<h[j].length&&(s[t++]=h[j][m]);return s};for(var c={MODE_NUMBER:1,MODE_ALPHA_NUM:2,MODE_8BIT_BYTE:4,MODE_KANJI:8},d={L:1,M:0,Q:3,H:2},e={PATTERN000:0,PATTERN001:1,PATTERN010:2,PATTERN011:3,PATTERN100:4,PATTERN101:5,PATTERN110:6,PATTERN111:7},f={PATTERN_POSITION_TABLE:[[],[6,18],[6,22],[6,26],[6,30],[6,34],[6,22,38],[6,24,42],[6,26,46],[6,28,50],[6,30,54],[6,32,58],[6,34,62],[6,26,46,66],[6,26,48,70],[6,26,50,74],[6,30,54,78],[6,30,56,82],[6,30,58,86],[6,34,62,90],[6,28,50,72,94],[6,26,50,74,98],[6,30,54,78,102],[6,28,54,80,106],[6,32,58,84,110],[6,30,58,86,114],[6,34,62,90,118],[6,26,50,74,98,122],[6,30,54,78,102,126],[6,26,52,78,104,130],[6,30,56,82,108,134],[6,34,60,86,112,138],[6,30,58,86,114,142],[6,34,62,90,118,146],[6,30,54,78,102,126,150],[6,24,50,76,102,128,154],[6,28,54,80,106,132,158],[6,32,58,84,110,136,162],[6,26,54,82,110,138,166],[6,30,58,86,114,142,170]],G15:1335,G18:7973,G15_MASK:21522,getBCHTypeInfo:function(a){for(var b=a<<10;f.getBCHDigit(b)-f.getBCHDigit(f.G15)>=0;)b^=f.G15<<f.getBCHDigit(b)-f.getBCHDigit(f.G15);return(a<<10|b)^f.G15_MASK},getBCHTypeNumber:function(a){for(var b=a<<12;f.getBCHDigit(b)-f.getBCHDigit(f.G18)>=0;)b^=f.G18<<f.getBCHDigit(b)-f.getBCHDigit(f.G18);return a<<12|b},getBCHDigit:function(a){for(var b=0;0!=a;)b++,a>>>=1;return b},getPatternPosition:function(a){return f.PATTERN_POSITION_TABLE[a-1]},getMask:function(a,b,c){switch(a){case e.PATTERN000:return 0==(b+c)%2;case e.PATTERN001:return 0==b%2;case e.PATTERN010:return 0==c%3;case e.PATTERN011:return 0==(b+c)%3;case e.PATTERN100:return 0==(Math.floor(b/2)+Math.floor(c/3))%2;case e.PATTERN101:return 0==b*c%2+b*c%3;case e.PATTERN110:return 0==(b*c%2+b*c%3)%2;case e.PATTERN111:return 0==(b*c%3+(b+c)%2)%2;default:throw new Error("bad maskPattern:"+a)}},getErrorCorrectPolynomial:function(a){for(var b=new i([1],0),c=0;a>c;c++)b=b.multiply(new i([1,g.gexp(c)],0));return b},getLengthInBits:function(a,b){if(b>=1&&10>b)switch(a){case c.MODE_NUMBER:return 10;case c.MODE_ALPHA_NUM:return 9;case c.MODE_8BIT_BYTE:return 8;case c.MODE_KANJI:return 8;default:throw new Error("mode:"+a)}else if(27>b)switch(a){case c.MODE_NUMBER:return 12;case c.MODE_ALPHA_NUM:return 11;case c.MODE_8BIT_BYTE:return 16;case c.MODE_KANJI:return 10;default:throw new Error("mode:"+a)}else{if(!(41>b))throw new Error("type:"+b);switch(a){case c.MODE_NUMBER:return 14;case c.MODE_ALPHA_NUM:return 13;case c.MODE_8BIT_BYTE:return 16;case c.MODE_KANJI:return 12;default:throw new Error("mode:"+a)}}},getLostPoint:function(a){for(var b=a.getModuleCount(),c=0,d=0;b>d;d++)for(var e=0;b>e;e++){for(var f=0,g=a.isDark(d,e),h=-1;1>=h;h++)if(!(0>d+h||d+h>=b))for(var i=-1;1>=i;i++)0>e+i||e+i>=b||(0!=h||0!=i)&&g==a.isDark(d+h,e+i)&&f++;f>5&&(c+=3+f-5)}for(var d=0;b-1>d;d++)for(var e=0;b-1>e;e++){var j=0;a.isDark(d,e)&&j++,a.isDark(d+1,e)&&j++,a.isDark(d,e+1)&&j++,a.isDark(d+1,e+1)&&j++,(0==j||4==j)&&(c+=3)}for(var d=0;b>d;d++)for(var e=0;b-6>e;e++)a.isDark(d,e)&&!a.isDark(d,e+1)&&a.isDark(d,e+2)&&a.isDark(d,e+3)&&a.isDark(d,e+4)&&!a.isDark(d,e+5)&&a.isDark(d,e+6)&&(c+=40);for(var e=0;b>e;e++)for(var d=0;b-6>d;d++)a.isDark(d,e)&&!a.isDark(d+1,e)&&a.isDark(d+2,e)&&a.isDark(d+3,e)&&a.isDark(d+4,e)&&!a.isDark(d+5,e)&&a.isDark(d+6,e)&&(c+=40);for(var k=0,e=0;b>e;e++)for(var d=0;b>d;d++)a.isDark(d,e)&&k++;var l=Math.abs(100*k/b/b-50)/5;return c+=10*l}},g={glog:function(a){if(1>a)throw new Error("glog("+a+")");return g.LOG_TABLE[a]},gexp:function(a){for(;0>a;)a+=255;for(;a>=256;)a-=255;return g.EXP_TABLE[a]},EXP_TABLE:new Array(256),LOG_TABLE:new Array(256)},h=0;8>h;h++)g.EXP_TABLE[h]=1<<h;for(var h=8;256>h;h++)g.EXP_TABLE[h]=g.EXP_TABLE[h-4]^g.EXP_TABLE[h-5]^g.EXP_TABLE[h-6]^g.EXP_TABLE[h-8];for(var h=0;255>h;h++)g.LOG_TABLE[g.EXP_TABLE[h]]=h;i.prototype={get:function(a){return this.num[a]},getLength:function(){return this.num.length},multiply:function(a){for(var b=new Array(this.getLength()+a.getLength()-1),c=0;c<this.getLength();c++)for(var d=0;d<a.getLength();d++)b[c+d]^=g.gexp(g.glog(this.get(c))+g.glog(a.get(d)));return new i(b,0)},mod:function(a){if(this.getLength()-a.getLength()<0)return this;for(var b=g.glog(this.get(0))-g.glog(a.get(0)),c=new Array(this.getLength()),d=0;d<this.getLength();d++)c[d]=this.get(d);for(var d=0;d<a.getLength();d++)c[d]^=g.gexp(g.glog(a.get(d))+b);return new i(c,0).mod(a)}},j.RS_BLOCK_TABLE=[[1,26,19],[1,26,16],[1,26,13],[1,26,9],[1,44,34],[1,44,28],[1,44,22],[1,44,16],[1,70,55],[1,70,44],[2,35,17],[2,35,13],[1,100,80],[2,50,32],[2,50,24],[4,25,9],[1,134,108],[2,67,43],[2,33,15,2,34,16],[2,33,11,2,34,12],[2,86,68],[4,43,27],[4,43,19],[4,43,15],[2,98,78],[4,49,31],[2,32,14,4,33,15],[4,39,13,1,40,14],[2,121,97],[2,60,38,2,61,39],[4,40,18,2,41,19],[4,40,14,2,41,15],[2,146,116],[3,58,36,2,59,37],[4,36,16,4,37,17],[4,36,12,4,37,13],[2,86,68,2,87,69],[4,69,43,1,70,44],[6,43,19,2,44,20],[6,43,15,2,44,16],[4,101,81],[1,80,50,4,81,51],[4,50,22,4,51,23],[3,36,12,8,37,13],[2,116,92,2,117,93],[6,58,36,2,59,37],[4,46,20,6,47,21],[7,42,14,4,43,15],[4,133,107],[8,59,37,1,60,38],[8,44,20,4,45,21],[12,33,11,4,34,12],[3,145,115,1,146,116],[4,64,40,5,65,41],[11,36,16,5,37,17],[11,36,12,5,37,13],[5,109,87,1,110,88],[5,65,41,5,66,42],[5,54,24,7,55,25],[11,36,12],[5,122,98,1,123,99],[7,73,45,3,74,46],[15,43,19,2,44,20],[3,45,15,13,46,16],[1,135,107,5,136,108],[10,74,46,1,75,47],[1,50,22,15,51,23],[2,42,14,17,43,15],[5,150,120,1,151,121],[9,69,43,4,70,44],[17,50,22,1,51,23],[2,42,14,19,43,15],[3,141,113,4,142,114],[3,70,44,11,71,45],[17,47,21,4,48,22],[9,39,13,16,40,14],[3,135,107,5,136,108],[3,67,41,13,68,42],[15,54,24,5,55,25],[15,43,15,10,44,16],[4,144,116,4,145,117],[17,68,42],[17,50,22,6,51,23],[19,46,16,6,47,17],[2,139,111,7,140,112],[17,74,46],[7,54,24,16,55,25],[34,37,13],[4,151,121,5,152,122],[4,75,47,14,76,48],[11,54,24,14,55,25],[16,45,15,14,46,16],[6,147,117,4,148,118],[6,73,45,14,74,46],[11,54,24,16,55,25],[30,46,16,2,47,17],[8,132,106,4,133,107],[8,75,47,13,76,48],[7,54,24,22,55,25],[22,45,15,13,46,16],[10,142,114,2,143,115],[19,74,46,4,75,47],[28,50,22,6,51,23],[33,46,16,4,47,17],[8,152,122,4,153,123],[22,73,45,3,74,46],[8,53,23,26,54,24],[12,45,15,28,46,16],[3,147,117,10,148,118],[3,73,45,23,74,46],[4,54,24,31,55,25],[11,45,15,31,46,16],[7,146,116,7,147,117],[21,73,45,7,74,46],[1,53,23,37,54,24],[19,45,15,26,46,16],[5,145,115,10,146,116],[19,75,47,10,76,48],[15,54,24,25,55,25],[23,45,15,25,46,16],[13,145,115,3,146,116],[2,74,46,29,75,47],[42,54,24,1,55,25],[23,45,15,28,46,16],[17,145,115],[10,74,46,23,75,47],[10,54,24,35,55,25],[19,45,15,35,46,16],[17,145,115,1,146,116],[14,74,46,21,75,47],[29,54,24,19,55,25],[11,45,15,46,46,16],[13,145,115,6,146,116],[14,74,46,23,75,47],[44,54,24,7,55,25],[59,46,16,1,47,17],[12,151,121,7,152,122],[12,75,47,26,76,48],[39,54,24,14,55,25],[22,45,15,41,46,16],[6,151,121,14,152,122],[6,75,47,34,76,48],[46,54,24,10,55,25],[2,45,15,64,46,16],[17,152,122,4,153,123],[29,74,46,14,75,47],[49,54,24,10,55,25],[24,45,15,46,46,16],[4,152,122,18,153,123],[13,74,46,32,75,47],[48,54,24,14,55,25],[42,45,15,32,46,16],[20,147,117,4,148,118],[40,75,47,7,76,48],[43,54,24,22,55,25],[10,45,15,67,46,16],[19,148,118,6,149,119],[18,75,47,31,76,48],[34,54,24,34,55,25],[20,45,15,61,46,16]],j.getRSBlocks=function(a,b){var c=j.getRsBlockTable(a,b);if(void 0==c)throw new Error("bad rs block @ typeNumber:"+a+"/errorCorrectLevel:"+b);for(var d=c.length/3,e=[],f=0;d>f;f++)for(var g=c[3*f+0],h=c[3*f+1],i=c[3*f+2],k=0;g>k;k++)e.push(new j(h,i));return e},j.getRsBlockTable=function(a,b){switch(b){case d.L:return j.RS_BLOCK_TABLE[4*(a-1)+0];case d.M:return j.RS_BLOCK_TABLE[4*(a-1)+1];case d.Q:return j.RS_BLOCK_TABLE[4*(a-1)+2];case d.H:return j.RS_BLOCK_TABLE[4*(a-1)+3];default:return void 0}},k.prototype={get:function(a){var b=Math.floor(a/8);return 1==(1&this.buffer[b]>>>7-a%8)},put:function(a,b){for(var c=0;b>c;c++)this.putBit(1==(1&a>>>b-c-1))},getLengthInBits:function(){return this.length},putBit:function(a){var b=Math.floor(this.length/8);this.buffer.length<=b&&this.buffer.push(0),a&&(this.buffer[b]|=128>>>this.length%8),this.length++}};var l=[[17,14,11,7],[32,26,20,14],[53,42,32,24],[78,62,46,34],[106,84,60,44],[134,106,74,58],[154,122,86,64],[192,152,108,84],[230,180,130,98],[271,213,151,119],[321,251,177,137],[367,287,203,155],[425,331,241,177],[458,362,258,194],[520,412,292,220],[586,450,322,250],[644,504,364,280],[718,560,394,310],[792,624,442,338],[858,666,482,382],[929,711,509,403],[1003,779,565,439],[1091,857,611,461],[1171,911,661,511],[1273,997,715,535],[1367,1059,751,593],[1465,1125,805,625],[1528,1190,868,658],[1628,1264,908,698],[1732,1370,982,742],[1840,1452,1030,790],[1952,1538,1112,842],[2068,1628,1168,898],[2188,1722,1228,958],[2303,1809,1283,983],[2431,1911,1351,1051],[2563,1989,1423,1093],[2699,2099,1499,1139],[2809,2213,1579,1219],[2953,2331,1663,1273]],o=function(){var a=function(a,b){this._el=a,this._htOption=b};return a.prototype.draw=function(a){function g(a,b){var c=document.createElementNS("http://www.w3.org/2000/svg",a);for(var d in b)b.hasOwnProperty(d)&&c.setAttribute(d,b[d]);return c}var b=this._htOption,c=this._el,d=a.getModuleCount();Math.floor(b.width/d),Math.floor(b.height/d),this.clear();var h=g("svg",{viewBox:"0 0 "+String(d)+" "+String(d),width:"100%",height:"100%",fill:b.colorLight});h.setAttributeNS("http://www.w3.org/2000/xmlns/","xmlns:xlink","http://www.w3.org/1999/xlink"),c.appendChild(h),h.appendChild(g("rect",{fill:b.colorDark,width:"1",height:"1",id:"template"}));for(var i=0;d>i;i++)for(var j=0;d>j;j++)if(a.isDark(i,j)){var k=g("use",{x:String(i),y:String(j)});k.setAttributeNS("http://www.w3.org/1999/xlink","href","#template"),h.appendChild(k)}},a.prototype.clear=function(){for(;this._el.hasChildNodes();)this._el.removeChild(this._el.lastChild)},a}(),p="svg"===document.documentElement.tagName.toLowerCase(),q=p?o:m()?function(){function a(){this._elImage.src=this._elCanvas.toDataURL("image/png"),this._elImage.style.display="block",this._elCanvas.style.display="none"}function d(a,b){var c=this;if(c._fFail=b,c._fSuccess=a,null===c._bSupportDataURI){var d=document.createElement("img"),e=function(){c._bSupportDataURI=!1,c._fFail&&_fFail.call(c)},f=function(){c._bSupportDataURI=!0,c._fSuccess&&c._fSuccess.call(c)};return d.onabort=e,d.onerror=e,d.onload=f,d.src="data:image/gif;base64,iVBORw0KGgoAAAANSUhEUgAAAAUAAAAFCAYAAACNbyblAAAAHElEQVQI12P4//8/w38GIAXDIBKE0DHxgljNBAAO9TXL0Y4OHwAAAABJRU5ErkJggg==",void 0}c._bSupportDataURI===!0&&c._fSuccess?c._fSuccess.call(c):c._bSupportDataURI===!1&&c._fFail&&c._fFail.call(c)}if(this._android&&this._android<=2.1){var b=1/window.devicePixelRatio,c=CanvasRenderingContext2D.prototype.drawImage;CanvasRenderingContext2D.prototype.drawImage=function(a,d,e,f,g,h,i,j){if("nodeName"in a&&/img/i.test(a.nodeName))for(var l=arguments.length-1;l>=1;l--)arguments[l]=arguments[l]*b;else"undefined"==typeof j&&(arguments[1]*=b,arguments[2]*=b,arguments[3]*=b,arguments[4]*=b);c.apply(this,arguments)}}var e=function(a,b){this._bIsPainted=!1,this._android=n(),this._htOption=b,this._elCanvas=document.createElement("canvas"),this._elCanvas.width=b.width,this._elCanvas.height=b.height,a.appendChild(this._elCanvas),this._el=a,this._oContext=this._elCanvas.getContext("2d"),this._bIsPainted=!1,this._elImage=document.createElement("img"),this._elImage.style.display="none",this._el.appendChild(this._elImage),this._bSupportDataURI=null};return e.prototype.draw=function(a){var b=this._elImage,c=this._oContext,d=this._htOption,e=a.getModuleCount(),f=d.width/e,g=d.height/e,h=Math.round(f),i=Math.round(g);b.style.display="none",this.clear();for(var j=0;e>j;j++)for(var k=0;e>k;k++){var l=a.isDark(j,k),m=k*f,n=j*g;c.strokeStyle=l?d.colorDark:d.colorLight,c.lineWidth=1,c.fillStyle=l?d.colorDark:d.colorLight,c.fillRect(m,n,f,g),c.strokeRect(Math.floor(m)+.5,Math.floor(n)+.5,h,i),c.strokeRect(Math.ceil(m)-.5,Math.ceil(n)-.5,h,i)}this._bIsPainted=!0},e.prototype.makeImage=function(){this._bIsPainted&&d.call(this,a)},e.prototype.isPainted=function(){return this._bIsPainted},e.prototype.clear=function(){this._oContext.clearRect(0,0,this._elCanvas.width,this._elCanvas.height),this._bIsPainted=!1},e.prototype.round=function(a){return a?Math.floor(1e3*a)/1e3:a},e}():function(){var a=function(a,b){this._el=a,this._htOption=b};return a.prototype.draw=function(a){for(var b=this._htOption,c=this._el,d=a.getModuleCount(),e=Math.floor(b.width/d),f=Math.floor(b.height/d),g=['<table style="border:0;border-collapse:collapse;">'],h=0;d>h;h++){g.push("<tr>");for(var i=0;d>i;i++)g.push('<td style="border:0;border-collapse:collapse;padding:0;margin:0;width:'+e+"px;height:"+f+"px;background-color:"+(a.isDark(h,i)?b.colorDark:b.colorLight)+';"></td>');g.push("</tr>")}g.push("</table>"),c.innerHTML=g.join("");var j=c.childNodes[0],k=(b.width-j.offsetWidth)/2,l=(b.height-j.offsetHeight)/2;k>0&&l>0&&(j.style.margin=l+"px "+k+"px")},a.prototype.clear=function(){this._el.innerHTML=""},a}();QRCode=function(a,b){if(this._htOption={width:256,height:256,typeNumber:4,colorDark:"#000000",colorLight:"#ffffff",correctLevel:d.H},"string"==typeof b&&(b={text:b}),b)for(var c in b)this._htOption[c]=b[c];"string"==typeof a&&(a=document.getElementById(a)),this._android=n(),this._el=a,this._oQRCode=null,this._oDrawing=new q(this._el,this._htOption),this._htOption.text&&this.makeCode(this._htOption.text)},QRCode.prototype.makeCode=function(a){this._oQRCode=new b(r(a,this._htOption.correctLevel),this._htOption.correctLevel),this._oQRCode.addData(a),this._oQRCode.make(),this._el.title=a,this._oDrawing.draw(this._oQRCode),this.makeImage()},QRCode.prototype.makeImage=function(){"function"==typeof this._oDrawing.makeImage&&(!this._android||this._android>=3)&&this._oDrawing.makeImage()},QRCode.prototype.clear=function(){this._oDrawing.clear()},QRCode.CorrectLevel=d}();
