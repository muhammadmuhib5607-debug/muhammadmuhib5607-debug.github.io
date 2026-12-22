'use strict';
/* Muhib Temp Mail — provider adapters + saved mailboxes (localStorage) + OTP helper */
const $ = id => document.getElementById(id);
const STORE_KEY = 'muhibTempMail.v1';
const BLOCKED_DOMAINS = new Set(['adultsexshop.com','g2g.com','cmcmarkets.com','offgamers.com','safufinance.vip','db-nft.nl','tradingsafely.net']);

function loadStore(){
  try{ return JSON.parse(localStorage.getItem(STORE_KEY)) || {}; }catch(e){ return {}; }
}
let store = Object.assign({mailboxes:[], activeId:null, theme:'dark', readIds:{}}, loadStore());
function saveStore(){ localStorage.setItem(STORE_KEY, JSON.stringify(store)); }
let messages = [];
let providerState = {}; // id -> {online, domains, note}
let pollTimer = null, savedTimer = null, currentReader = null;

function toast(text){
  const t = $('toast'); t.textContent = text; t.hidden = false;
  clearTimeout(t._h); t._h = setTimeout(()=> t.hidden = true, 2600);
}
async function copyText(text, okMsg){
  try{ await navigator.clipboard.writeText(text); }
  catch(e){
    const ta = document.createElement('textarea'); ta.value = text; document.body.appendChild(ta);
    ta.select(); document.execCommand('copy'); ta.remove();
  }
  toast(okMsg || 'Copied ✓');
}
function esc(s){ return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
function randUser(){
  const words = ['muhib','harry','boss','tiger','lion','star','king','cool','fast','smart','happy','royal'];
  return words[Math.floor(Math.random()*words.length)] + Math.floor(1000 + Math.random()*90000);
}
function randPass(){
  const a = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  return Array.from({length:16}, () => a[Math.floor(Math.random()*a.length)]).join('');
}
async function fetchJSON(url, opts = {}, timeoutMs = 20000){
  const ctrl = new AbortController();
  const h = setTimeout(()=> ctrl.abort(), timeoutMs);
  try{
    const res = await fetch(url, Object.assign({}, opts, {signal: ctrl.signal}));
    const text = await res.text();
    let data = null; try{ data = JSON.parse(text); }catch(e){}
    if(!res.ok) throw new Error((data && (data.error || data.message || data.detail)) || ('HTTP ' + res.status));
    return data;
  } finally { clearTimeout(h); }
}

/* ---------- OTP / link extraction ---------- */
function extractCodes(text){
  if(!text) return [];
  const found = [];
  const patterns = [
    /\b([0-9]{4,8})\b[^.\n]{0,40}(?:otp|code|verification|verify|pin)/gi,
    /(?:otp|code|verification|verify|pin|passcode|one[-\s]?time)(?:[^0-9]{0,40}?)\b([0-9]{4,8})\b/gi,
    /(?:otp|code|verification|verify)(?:[^A-Za-z0-9]{0,20}|[^0-9]{0,30}?)\b([A-Za-z0-9]*[0-9][A-Za-z0-9]*)\b/gi,
    /\b([0-9]{6})\b/g,
    /\b([0-9]{4,8})\b/g
  ];
  for(const re of patterns){
    let m;
    while((m = re.exec(text)) !== null){
      const code = m[1];
      if(code.length < 4 || code.length > 8) continue;
      if(/^(19|20)\d\d$/.test(code)) continue; // year
      if(!found.includes(code)) found.push(code);
      if(found.length >= 4) break;
    }
    if(found.length) break;
  }
  return found;
}
function extractLinks(text){
  if(!text) return [];
  const urls = text.match(/https?:\/\/[^\s"'<>)\]]+/gi) || [];
  const good = urls.filter(u => /verify|confirm|activate|otp|code|auth|login|reset/i.test(u));
  return [...new Set(good.length ? good : urls)].slice(0, 3);
}
function stripHtml(html){
  const d = document.createElement('div'); d.innerHTML = html || '';
  return (d.textContent || '').replace(/\n{3,}/g, '\n\n').trim();
}

/* ---------- Providers ---------- */
const Providers = {
  tmf: {
    name: 'Temp-Mail-Free',
    note: 'Many domains. No password needed — the address itself opens the inbox, so keep it private. Messages are cleaned by the host after about 7 days.',
    async domains(){
      const d = await fetchJSON('https://temp-mail-free.com/api/domains/');
      const list = (d.domains || []).filter(x => !BLOCKED_DOMAINS.has(x));
      if(!list.length) throw new Error('No domains right now');
      return list;
    },
    async create(username, domain){
      const address = username + '@' + domain;
      await this.list({address, username, domain}); // verify inbox responds
      return {address, username, domain, secret:{}};
    },
    async list(mb){
      const d = await fetchJSON(`https://temp-mail-free.com/api/email/${encodeURIComponent(mb.domain)}/${encodeURIComponent(mb.username)}/?page=1&limit=50`);
      return (d.emails || []).map(e => ({
        id: String(e.id), from: e.sender || e.from || 'Unknown', subject: e.subject || '(no subject)',
        date: e.date || e.created_at || '', text: e.body || e.text || stripHtml(e.html_body || e.html || ''),
        html: e.html_body || e.html || ''
      }));
    },
    async remove(mb, id){
      await fetchJSON(`https://temp-mail-free.com/api/email/${encodeURIComponent(mb.domain)}/${encodeURIComponent(mb.username)}/${encodeURIComponent(id)}`, {method:'DELETE'});
    }
  },
  guerrilla: {
    name: 'Guerrilla Mail',
    note: 'Classic temp mail host. Address works again later with the same username; old messages expire after about 1 hour on this host.',
    async domains(){ return ['guerrillamailblock.com', 'sharklasers.com']; },
    async session(username){
      const first = await fetchJSON('https://api.guerrillamail.com/ajax.php?f=get_email_address');
      const sid = first.sid_token;
      const set = await fetchJSON(`https://api.guerrillamail.com/ajax.php?f=set_email_user&email_user=${encodeURIComponent(username)}&sid_token=${encodeURIComponent(sid)}`);
      return {sid: set.sid_token || sid, address: set.email_addr};
    },
    async create(username, domain){
      const s = await this.session(username);
      return {address: username + '@' + domain, username, domain, secret:{sid:s.sid}};
    },
    async list(mb){
      let sid = mb.secret && mb.secret.sid;
      const fetchList = async token => fetchJSON(`https://api.guerrillamail.com/ajax.php?f=get_email_list&offset=0&sid_token=${encodeURIComponent(token)}`);
      let d;
      try{ d = await fetchList(sid); if(!d || !Array.isArray(d.list)) throw new Error('session expired'); }
      catch(e){
        const s = await this.session(mb.username);
        mb.secret = {sid:s.sid}; saveStore();
        d = await fetchList(s.sid);
      }
      const token = (mb.secret && mb.secret.sid) || sid;
      const out = [];
      for(const e of (d.list || []).slice(0, 20)){
        let full = e;
        if(!e.mail_body){
          try{ full = await fetchJSON(`https://api.guerrillamail.com/ajax.php?f=fetch_email&email_id=${encodeURIComponent(e.mail_id)}&sid_token=${encodeURIComponent(token)}`); }
          catch(err){ /* keep list version */ }
        }
        out.push({
          id: String(full.mail_id || e.mail_id), from: full.mail_from || e.mail_from || 'Unknown',
          subject: full.mail_subject || e.mail_subject || '(no subject)',
          date: full.mail_date || e.mail_date || '',
          text: stripHtml(full.mail_body || full.mail_excerpt || e.mail_excerpt || ''),
          html: full.mail_body || ''
        });
      }
      return out;
    },
    async remove(mb, id){
      const sid = mb.secret && mb.secret.sid;
      await fetchJSON(`https://api.guerrillamail.com/ajax.php?f=del_email&email_ids[]=${encodeURIComponent(id)}&sid_token=${encodeURIComponent(sid)}`);
    }
  }
};
function mailTmAdapter(base, name){
  return {
    name,
    note: 'Account-based host with password login (saved in your browser). Shown only when it has active domains.',
    async domains(){
      const d = await fetchJSON(base + '/domains', {headers:{Accept:'application/json'}}, 12000);
      const list = ((d && d['hydra:member']) || []).filter(x => x.isActive !== false).map(x => x.domain);
      if(!list.length) throw new Error('No active domains right now');
      return list;
    },
    async create(username, domain){
      const address = username + '@' + domain;
      const password = randPass();
      await fetchJSON(base + '/accounts', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({address, password})});
      const tok = await fetchJSON(base + '/token', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({address, password})});
      return {address, username, domain, secret:{password, token: tok.token}};
    },
    async token(mb){
      if(mb.secret && mb.secret.token) return mb.secret.token;
      const tok = await fetchJSON(base + '/token', {method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({address: mb.address, password: mb.secret.password})});
      mb.secret.token = tok.token; saveStore();
      return tok.token;
    },
    async list(mb){
      let token = await this.token(mb);
      let d;
      try{ d = await fetchJSON(base + '/messages?page=1', {headers:{Authorization:'Bearer ' + token}}); }
      catch(e){ mb.secret.token = null; token = await this.token(mb);
        d = await fetchJSON(base + '/messages?page=1', {headers:{Authorization:'Bearer ' + token}}); }
      const items = (d && d['hydra:member']) || [];
      const full = [];
      for(const it of items.slice(0, 20)){
        try{
          const m = await fetchJSON(base + '/messages/' + it.id, {headers:{Authorization:'Bearer ' + token}});
          full.push({id:String(m.id), from:(m.from && (m.from.address || m.from.name)) || 'Unknown',
            subject:m.subject || '(no subject)', date:m.createdAt || '',
            text:m.text || stripHtml((m.html || []).join('')), html:(m.html || []).join('')});
        }catch(e){
          full.push({id:String(it.id), from:(it.from && it.from.address) || 'Unknown', subject:it.subject || '(no subject)',
            date:it.createdAt || '', text:it.intro || '', html:''});
        }
      }
      return full;
    },
    async remove(mb, id){
      const token = await this.token(mb);
      await fetchJSON(base + '/messages/' + encodeURIComponent(id), {method:'DELETE', headers:{Authorization:'Bearer ' + token}});
    }
  };
}
Providers.mailtm = mailTmAdapter('https://api.mail.tm', 'mail.tm');
Providers.mailgw = mailTmAdapter('https://api.mail.gw', 'mail.gw');

/* ---------- UI: providers / domains ---------- */
async function checkProviders(){
  const ids = Object.keys(Providers);
  await Promise.all(ids.map(async id => {
    try{
      const domains = await Providers[id].domains();
      providerState[id] = {online:true, domains, note: Providers[id].note};
    }catch(e){
      providerState[id] = {online:false, domains:[], note: Providers[id].note, error: e.message};
    }
  }));
  renderProviderSelect();
  const online = ids.filter(id => providerState[id].online);
  const totalDomains = online.reduce((n,id) => n + providerState[id].domains.length, 0);
  $('hostStatus').innerHTML = online.length
    ? `<b>● ${online.length} hosts online</b> · ${totalDomains} domains`
    : '● All hosts offline right now';
}
function renderProviderSelect(){
  const sel = $('providerSelect');
  const prev = sel.value;
  sel.innerHTML = Object.keys(Providers).map(id => {
    const st = providerState[id] || {};
    const label = Providers[id].name + (st.online ? ` — online (${st.domains.length} domains)` : ' — offline / no domains');
    return `<option value="${id}" ${st.online ? '' : 'disabled'}>${esc(label)}</option>`;
  }).join('');
  const firstOnline = Object.keys(Providers).find(id => providerState[id] && providerState[id].online);
  sel.value = (prev && providerState[prev] && providerState[prev].online) ? prev : (firstOnline || 'tmf');
  renderDomains();
}
function renderDomains(){
  const id = $('providerSelect').value;
  const st = providerState[id] || {domains:[]};
  $('domainSelect').innerHTML = st.domains.map(d => `<option value="${esc(d)}">@${esc(d)}</option>`).join('')
    || '<option value="">No domain available</option>';
  $('providerInfo').innerHTML =
    `<span class="dot ${st.online ? 'on' : 'off'}"></span><b>${esc(Providers[id].name)}</b> — ${st.online ? 'online' : 'offline right now'}<br>${esc(Providers[id].note)}`;
}

/* ---------- Saved mailboxes ---------- */
function activeMailbox(){ return store.mailboxes.find(m => m.id === store.activeId) || null; }
function renderSaved(){
  $('savedCount').textContent = store.mailboxes.length;
  const box = $('savedList');
  if(!store.mailboxes.length){
    box.innerHTML = '<div class="empty">No saved mailbox yet.<br>Create one and it will stay saved here.</div>';
    return;
  }
  box.innerHTML = store.mailboxes.map(mb => `
    <div class="saved-item ${mb.id === store.activeId ? 'active' : ''}" data-id="${mb.id}">
      <div class="addr">${esc(mb.label ? mb.label + ' · ' : '')}${esc(mb.address)}</div>
      <div class="meta"><span>${esc(Providers[mb.provider] ? Providers[mb.provider].name : mb.provider)}</span>
      ${mb.unread ? `<span class="new-badge">${mb.unread} new</span>` : ''}</div>
      <div class="actions">
        <button class="mini" data-act="open">Open</button>
        <button class="mini" data-act="copy">Copy</button>
        <button class="mini" data-act="rename">Rename</button>
        <button class="mini" data-act="delete">Delete</button>
      </div>
    </div>`).join('');
  box.querySelectorAll('.saved-item').forEach(el => {
    const mb = store.mailboxes.find(m => m.id === el.dataset.id);
    el.addEventListener('click', ev => {
      const act = ev.target.dataset && ev.target.dataset.act;
      if(act === 'copy'){ copyText(mb.address, 'Address copied ✓'); return; }
      if(act === 'rename'){
        const label = prompt('Name for this mailbox (e.g. Facebook, Game, Shop):', mb.label || '');
        if(label !== null){ mb.label = label.trim(); saveStore(); renderSaved(); }
        return;
      }
      if(act === 'delete'){
        if(confirm('Delete saved mailbox ' + mb.address + '?\nThe address will be removed from this browser.')){
          store.mailboxes = store.mailboxes.filter(m => m.id !== mb.id);
          if(store.activeId === mb.id) store.activeId = store.mailboxes.length ? store.mailboxes[0].id : null;
          saveStore(); renderSaved(); renderActive(); refreshInbox();
        }
        return;
      }
      store.activeId = mb.id; saveStore(); renderSaved(); renderActive(); refreshInbox();
    });
  });
}
function renderActive(){
  const mb = activeMailbox();
  $('activeAddress').textContent = mb ? mb.address : 'No mailbox yet — create one 👈';
  $('activeMeta').textContent = mb
    ? (mb.label ? mb.label + ' · ' : '') + (Providers[mb.provider] ? Providers[mb.provider].name : mb.provider) + ' · saved in this browser for reuse'
    : '';
  $('copyBtn').disabled = $('qrBtn').disabled = $('refreshBtn').disabled = !mb;
  if(!mb){ $('qrBox').hidden = true; $('otpCard').hidden = true; $('linkCard').hidden = true; }
}

/* ---------- Inbox ---------- */
function isRead(mb, msg){ return !!(store.readIds[mb.id + ':' + msg.id]); }
async function refreshInbox(silent){
  const mb = activeMailbox();
  if(!mb){
    $('inboxList').innerHTML = '<div class="empty">Create a mailbox, then use the address anywhere. OTP emails will appear here automatically.</div>';
    $('unreadBadge').hidden = true; $('pollInfo').textContent = '';
    return;
  }
  if(!silent) $('pollInfo').textContent = 'Checking…';
  try{
    const list = await Providers[mb.provider].list(mb);
    list.sort((a,b) => String(b.date).localeCompare(String(a.date)));
    const newOnes = list.filter(m => !isRead(mb, m) && !messages.some(o => o.id === m.id));
    messages = list;
    mb.unread = list.filter(m => !isRead(mb, m)).length;
    saveStore(); renderSaved(); renderInbox();
    $('pollInfo').textContent = 'Auto-checks every 8 seconds · last ' + new Date().toLocaleTimeString();
    if(silent && newOnes.length && messages.length > newOnes.length) toast('📩 New email arrived!');
  }catch(e){
    $('pollInfo').textContent = 'Inbox check failed: ' + e.message + ' (will retry)';
  }
}
function renderInbox(){
  const mb = activeMailbox();
  const q = ($('searchInput').value || '').toLowerCase();
  const shown = messages.filter(m => !q || (m.from + ' ' + m.subject + ' ' + m.text).toLowerCase().includes(q));
  const unread = mb ? messages.filter(m => !isRead(mb, m)).length : 0;
  $('unreadBadge').hidden = !unread;
  $('unreadBadge').textContent = unread + ' new';
  renderOtpBanner();
  if(!shown.length){
    $('inboxList').innerHTML = '<div class="empty">📭 No email yet.<br>Use this address for signup, then wait a few seconds — OTP mail will show here automatically.</div>';
    return;
  }
  $('inboxList').innerHTML = shown.map(m => {
    const codes = extractCodes(m.subject + '\n' + m.text);
    return `<button class="mail-item ${mb && !isRead(mb,m) ? 'unread' : ''}" data-id="${esc(m.id)}">
      <span class="avatar">${esc((m.from || '?').trim().charAt(0).toUpperCase() || '?')}</span>
      <span><span class="from">${esc(m.from)}</span>${codes.length ? `<span class="code-chip">${esc(codes[0])}</span>` : ''}
      <div class="subj">${esc(m.subject)}</div>
      <div class="prev">${esc((m.text || '').replace(/\s+/g,' ').slice(0,140))}</div></span>
      <span class="when">${esc(formatDate(m.date))}</span>
    </button>`;
  }).join('');
  $('inboxList').querySelectorAll('.mail-item').forEach(el =>
    el.addEventListener('click', () => openMessage(el.dataset.id)));
}
function formatDate(d){
  if(!d) return '';
  const t = new Date(d);
  if(isNaN(t)) return String(d);
  const today = new Date().toDateString() === t.toDateString();
  return today ? t.toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'})
               : t.toLocaleDateString([], {day:'numeric', month:'short'});
}
function renderOtpBanner(){
  let best = null;
  for(const m of messages){
    const codes = extractCodes(m.subject + '\n' + m.text);
    if(codes.length){ best = {code: codes[0], from: m.from, subject: m.subject, links: extractLinks(m.text + ' ' + stripHtml(m.html))}; break; }
  }
  if(best){
    $('otpCard').hidden = false;
    $('otpCode').textContent = best.code;
    $('otpFrom').textContent = 'From ' + best.from + ' · ' + best.subject;
    $('copyOtpBtn').onclick = () => copyText(best.code, 'OTP copied ✓');
  } else $('otpCard').hidden = true;
  const links = best ? best.links : (messages.length ? extractLinks(messages[0].text) : []);
  if(links.length){
    $('linkCard').hidden = false;
    $('linkCard').innerHTML = '<span class="label" style="align-self:center">🔗 Verification link</span>' +
      links.map(u => `<a class="btn ghost small" href="${esc(u)}" target="_blank" rel="noopener noreferrer">Open link ↗</a>`).join('');
  } else $('linkCard').hidden = true;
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
    (codes.length ? `<div class="reader-otp"><span class="otp-code" style="font-size:34px">${esc(codes[0])}</span>
      <button class="btn primary" id="readerCopyOtp">Copy OTP</button></div>` : '') +
    (links.length ? '<div class="row wrap">' + links.map(u =>
      `<a class="btn ghost small" href="${esc(u)}" target="_blank" rel="noopener noreferrer">Open verification link ↗</a>`).join('') + '</div>' : '');
  const rc = $('readerCopyOtp');
  if(rc) rc.onclick = () => copyText(codes[0], 'OTP copied ✓');
  $('readerText').textContent = m.text || '(empty message)';
  $('readerText').hidden = false;
  const frame = $('readerHtml');
  frame.hidden = true;
  frame.srcdoc = m.html || '';
  $('readerModal').hidden = false;
}

/* ---------- Create ---------- */
async function createMailbox(){
  const providerId = $('providerSelect').value;
  const domain = $('domainSelect').value;
  let username = ($('usernameInput').value || '').trim().toLowerCase().replace(/[^a-z0-9._-]/g, '');
  if(!username) username = randUser();
  const msg = $('createMsg');
  if(!domain){ msg.className = 'msg err'; msg.textContent = 'This host has no domain right now. Choose another host.'; return; }
  const existing = store.mailboxes.find(m => m.provider === providerId && m.address === username + '@' + domain);
  if(existing){
    store.activeId = existing.id; saveStore(); renderSaved(); renderActive(); refreshInbox();
    msg.className = 'msg ok'; msg.textContent = 'This mailbox is already saved — opened it for you ✓';
    return;
  }
  $('createBtn').disabled = true;
  msg.className = 'msg'; msg.textContent = 'Creating mailbox…';
  try{
    const created = await Providers[providerId].create(username, domain);
    const mb = Object.assign({id: 'mb' + Date.now() + Math.floor(Math.random()*9999),
      provider: providerId, label:'', unread:0, createdAt: new Date().toISOString()}, created);
    store.mailboxes.unshift(mb);
    store.activeId = mb.id;
    saveStore(); renderSaved(); renderActive();
    msg.className = 'msg ok';
    msg.textContent = '✓ Mailbox created and saved: ' + mb.address;
    $('usernameInput').value = '';
    messages = []; renderInbox(); refreshInbox();
    copyText(mb.address, 'New address copied ✓');
  }catch(e){
    msg.className = 'msg err';
    msg.textContent = 'Could not create mailbox: ' + e.message + '. Try another username or host.';
  } finally { $('createBtn').disabled = false; }
}

/* ---------- Saved counts (gentle) ---------- */
async function checkSavedCounts(){
  for(const mb of store.mailboxes){
    if(mb.id === store.activeId) continue;
    try{
      const list = await Providers[mb.provider].list(mb);
      mb.unread = list.filter(m => !isRead(mb, m)).length;
    }catch(e){ /* keep old count */ }
    await new Promise(r => setTimeout(r, 1200));
  }
  saveStore(); renderSaved();
}

/* ---------- Backup ---------- */
function exportBackup(){
  const blob = new Blob([JSON.stringify({app:'muhib-temp-mail', version:1, mailboxes: store.mailboxes}, null, 2)], {type:'application/json'});
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'muhib-temp-mail-backup.json';
  a.click();
  URL.revokeObjectURL(a.href);
  toast('Backup downloaded ✓ Keep it private — it can open your mailboxes.');
}
async function importBackup(file){
  try{
    const data = JSON.parse(await file.text());
    const list = Array.isArray(data) ? data : data.mailboxes;
    if(!Array.isArray(list)) throw new Error('bad file');
    let added = 0;
    for(const mb of list){
      if(mb && mb.address && Providers[mb.provider] && !store.mailboxes.some(m => m.address === mb.address && m.provider === mb.provider)){
        store.mailboxes.push(Object.assign({id:'mb' + Date.now() + added, label:'', unread:0, secret:{}}, mb));
        added++;
      }
    }
    if(!store.activeId && store.mailboxes.length) store.activeId = store.mailboxes[0].id;
    saveStore(); renderSaved(); renderActive(); refreshInbox();
    toast(added ? `Imported ${added} mailbox(es) ✓` : 'No new mailbox in that backup');
  }catch(e){ toast('Import failed: file is not a valid backup'); }
}

/* ---------- Wire up ---------- */
function applyTheme(){
  document.documentElement.dataset.theme = store.theme;
  $('themeBtn').textContent = store.theme === 'dark' ? '☀️' : '🌙';
}
$('themeBtn').onclick = () => { store.theme = store.theme === 'dark' ? 'light' : 'dark'; saveStore(); applyTheme(); };
$('providerSelect').onchange = renderDomains;
$('randomBtn').onclick = () => { $('usernameInput').value = randUser(); };
$('createBtn').onclick = createMailbox;
$('usernameInput').addEventListener('keydown', e => { if(e.key === 'Enter') createMailbox(); });
$('copyBtn').onclick = () => { const mb = activeMailbox(); if(mb) copyText(mb.address, 'Address copied ✓'); };
$('refreshBtn').onclick = () => refreshInbox();
$('qrBtn').onclick = () => {
  const mb = activeMailbox(); if(!mb) return;
  const box = $('qrBox');
  if(box.hidden){
    $('qrImg').src = 'https://api.qrserver.com/v1/create-qr-code/?size=160x160&data=' + encodeURIComponent(mb.address);
    box.hidden = false;
  } else box.hidden = true;
};
$('searchInput').addEventListener('input', renderInbox);
$('exportBtn').onclick = exportBackup;
$('importFile').addEventListener('change', e => { if(e.target.files[0]) importBackup(e.target.files[0]); e.target.value=''; });
$('readerClose').onclick = () => { $('readerModal').hidden = true; };
$('readerModal').addEventListener('click', e => { if(e.target === $('readerModal')) $('readerModal').hidden = true; });
$('readerTextBtn').onclick = () => { $('readerText').hidden = false; $('readerHtml').hidden = true; };
$('readerHtmlBtn').onclick = () => { $('readerText').hidden = true; $('readerHtml').hidden = false; };
$('readerDeleteBtn').onclick = async () => {
  const mb = activeMailbox();
  if(!mb || !currentReader) return;
  if(!confirm('Delete this message?')) return;
  try{
    await Providers[mb.provider].remove(mb, currentReader.id);
    messages = messages.filter(m => m.id !== currentReader.id);
    $('readerModal').hidden = true;
    renderInbox(); toast('Message deleted ✓');
  }catch(e){ toast('Delete failed: ' + e.message); }
};

applyTheme();
renderSaved();
renderActive();
checkProviders().then(() => refreshInbox());
pollTimer = setInterval(() => { if(!document.hidden && activeMailbox()) refreshInbox(true); }, 8000);
savedTimer = setInterval(() => { if(!document.hidden) checkSavedCounts(); }, 90000);
document.addEventListener('visibilitychange', () => { if(!document.hidden) refreshInbox(true); });
