'use strict';
const $=s=>document.querySelector(s);
const CATS=[['all','All'],['news','News'],['entertainment','Entertainment'],['general','General'],['sports','Sports'],['kids','Kids'],['music','Music'],['movies','Movies'],['religious','Religious'],['animation','Animation'],['documentary','Documentary'],['comedy','Comedy'],['education','Education'],['lifestyle','Lifestyle'],['cooking','Cooking'],['travel','Travel']];
let channels=[],byId=new Map(),view='pakistan',cat='all',country='PK',query='',shown=60,filtered=[];
let current=null,streamIndex=0,hls=null,stallTimer=null,watchTimer=null,lastTime=0,stallCount=0,triedStreams=new Set();
let favorites=new Set(JSON.parse(localStorage.getItem('mltv_favs')||'[]'));
let recent=JSON.parse(localStorage.getItem('mltv_recent')||'[]');
let goodStream=JSON.parse(localStorage.getItem('mltv_good')||'{}');
let settings=Object.assign({quality:'auto',buffer:'smooth',autoSwitch:true,badge:false},JSON.parse(localStorage.getItem('mltv_settings')||'{}'));
const video=$('#video'),grid=$('#grid');
function save(){localStorage.setItem('mltv_favs',JSON.stringify([...favorites]));localStorage.setItem('mltv_recent',JSON.stringify(recent.slice(0,30)));localStorage.setItem('mltv_good',JSON.stringify(goodStream));localStorage.setItem('mltv_settings',JSON.stringify(settings))}
function esc(s){return String(s||'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}
function initials(n){return n.split(/\s+/).filter(Boolean).slice(0,2).map(x=>x[0]).join('').toUpperCase()||'TV'}
function norm(s){return String(s||'').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[^a-z0-9 ]/g,' ')}

async function init(){
  buildChips();applySettingsUI();
  try{
    const r=await fetch('data.json?v=2');if(!r.ok)throw new Error(r.status);
    channels=await r.json();byId=new Map(channels.map(c=>[c.id,c]));
    const pk=channels.filter(c=>c.country==='PK').length;
    $('#liveCount').textContent=pk+' Pakistan • '+channels.length.toLocaleString()+' channels';
    buildCountries();applyFilters();
    const first=channels.find(c=>c.name==='Dunya News')||channels[0];
    if(first)$('#overlayPlay').onclick=()=>play(first,true);
  }catch(e){$('#liveCount').textContent='Could not load channels';$('#empty').hidden=false;$('#empty').textContent='Channels could not load. Check internet and refresh.'}
}
function buildChips(){
  $('#catChips').innerHTML=CATS.map(([id,name])=>`<button type="button" class="chip${id===cat?' active':''}" data-cat="${id}">${name}</button>`).join('');
  document.querySelectorAll('[data-cat]').forEach(b=>b.onclick=()=>{cat=b.dataset.cat;shown=60;buildChips();applyFilters()});
}
function buildCountries(){
  const counts=new Map(),names=new Map();
  channels.forEach(c=>{if(c.country){counts.set(c.country,(counts.get(c.country)||0)+1);names.set(c.country,c.countryName)}});
  const opts=[...counts.entries()].sort((a,b)=>(a[0]==='PK'?-1:b[0]==='PK'?1:(names.get(a[0])||a[0]).localeCompare(names.get(b[0])||b[0])));
  $('#countrySelect').innerHTML='<option value="">All countries</option>'+opts.map(([code,n])=>`<option value="${code}"${code===country?' selected':''}>${esc(names.get(code)||code)} (${n})</option>`).join('');
}
function applyFilters(){
  let list=channels;
  if(query){
    const words=norm(query).split(/\s+/).filter(Boolean);
    list=list.filter(c=>{const hay=norm(c.name+' '+c.countryName+' '+(c.cats||[]).join(' '));return words.every(w=>hay.includes(w))});
    list.sort((a,b)=>(norm(a.name).startsWith(norm(query))?0:1)-(norm(b.name).startsWith(norm(query))?0:1)||(a.country==='PK'?0:1)-(b.country==='PK'?0:1));
  }else if(view==='pakistan')list=list.filter(c=>c.country==='PK');
  else if(view==='favorites')list=list.filter(c=>favorites.has(c.id));
  else if(view==='recent')list=recent.map(id=>byId.get(id)).filter(Boolean);
  else if(country)list=list.filter(c=>c.country===country);
  if(cat!=='all')list=list.filter(c=>(c.cats||[]).includes(cat));
  filtered=list;
  const titles={pakistan:'Pakistan Live Channels',favorites:'Favorite Channels',recent:'Recently Watched',world:country?((channels.find(c=>c.country===country)||{}).countryName||'World')+' Live Channels':'World Live Channels'};
  $('#gridTitle').textContent=query?'Search results':titles[view];
  $('#gridCount').textContent=list.length.toLocaleString()+' channels';
  render();
}
function render(){
  const items=filtered.slice(0,shown);
  grid.innerHTML=items.map(c=>`
    <button type="button" class="card${current&&current.id===c.id?' playing':''}" data-id="${esc(c.id)}" aria-label="Watch ${esc(c.name)} live">
      <span class="logo-box">${c.logo?`<img loading="lazy" decoding="async" referrerpolicy="no-referrer" src="${esc(c.logo)}" alt="" onerror="this.outerHTML='<span class=logo-fallback>${esc(initials(c.name))}</span>'">`:`<span class="logo-fallback">${esc(initials(c.name))}</span>`}</span>
      <span class="card-name">${esc(c.name)}</span>
      <span class="card-sub"><span>${esc(c.countryName)}${c.cats&&c.cats[0]?' • '+esc(c.cats[0]):''}</span><span class="mini-live">● LIVE</span></span>
    </button>`).join('');
  grid.querySelectorAll('.card').forEach(card=>card.onclick=()=>{const c=byId.get(card.dataset.id);if(c)play(c,true)});
  $('#empty').hidden=filtered.length>0;
  $('#loadMore').hidden=filtered.length<=shown;
}
function setBuffer(on,text){$('#buffering').hidden=!on;if(text)$('#bufferText').textContent=text}
function stopHls(){clearTimeout(stallTimer);clearInterval(watchTimer);if(hls){try{hls.destroy()}catch(e){}hls=null}video.removeAttribute('src');try{video.load()}catch(e){}}
function play(channel,scroll){
  current=channel;triedStreams=new Set();
  const good=goodStream[channel.id];
  streamIndex=(typeof good==='number'&&channel.streams[good])?good:0;
  recent=[channel.id,...recent.filter(id=>id!==channel.id)].slice(0,30);save();
  $('#nowName').textContent=channel.name;
  $('#nowSub').textContent=channel.countryName+((channel.cats||[]).length?' • '+channel.cats.join(', '):'')+' • Live';
  const logo=$('#nowLogo');if(channel.logo){logo.src=channel.logo;logo.hidden=false;logo.onerror=()=>logo.hidden=true}else logo.hidden=true;
  updateFav();render();
  if(scroll)$('#playerWrap').scrollIntoView({behavior:'smooth',block:'start'});
  startStream();
}
function hlsConfig(){
  const smooth=settings.buffer==='smooth';
  return{enableWorker:true,lowLatencyMode:false,capLevelToPlayerSize:settings.quality!=='hd',
    backBufferLength:30,maxBufferLength:smooth?60:30,maxMaxBufferLength:smooth?120:60,
    maxBufferSize:120*1000*1000,maxBufferHole:0.5,
    abrEwmaDefaultEstimate:settings.quality==='smooth'?1500000:6000000,
    manifestLoadingTimeOut:8000,manifestLoadingMaxRetry:2,levelLoadingTimeOut:8000,levelLoadingMaxRetry:3,
    fragLoadingTimeOut:15000,fragLoadingMaxRetry:6,startFragPrefetch:true,testBandwidth:false};
}
function pickLevel(levels){
  if(!levels||!levels.length)return -1;
  const hs=levels.map((l,i)=>({i,h:l.height||0}));
  if(settings.quality==='hd'){const hd=hs.filter(x=>x.h>=720&&x.h<=1080);return (hd.length?hd[hd.length-1]:hs[hs.length-1]).i}
  if(settings.quality==='smooth'){const sd=hs.filter(x=>x.h>0&&x.h<=480);return sd.length?sd[sd.length-1].i:0}
  return -1;
}
function startStream(){
  if(!current)return;
  const url=current.streams[streamIndex];
  if(!url)return tryNext('No stream available.');
  triedStreams.add(streamIndex);
  $('#playerOverlay').style.display='none';
  $('#liveBadge').hidden=!settings.badge;
  setBuffer(true,'Loading '+current.name+'…');
  $('#playerNote').textContent='Connecting… stream '+(streamIndex+1)+' of '+current.streams.length;
  stopHls();stallCount=0;lastTime=0;
  let failed=false;
  const fail=reason=>{if(failed)return;failed=true;setBuffer(false);tryNext(reason)};
  if(window.Hls&&Hls.isSupported()){
    hls=new Hls(hlsConfig());
    hls.loadSource(url);hls.attachMedia(video);
    hls.on(Hls.Events.MANIFEST_PARSED,(e,data)=>{
      const lv=pickLevel(data.levels);if(lv>=0)hls.currentLevel=lv;
      video.play().catch(()=>{});
    });
    hls.on(Hls.Events.LEVEL_SWITCHED,(e,data)=>{
      const l=hls.levels&&hls.levels[data.level];
      if(l&&l.height)$('#playerNote').textContent='Now playing '+current.name+' • '+(l.height>=720?'HD ':'')+l.height+'p';
    });
    hls.on(Hls.Events.ERROR,(e,data)=>{
      if(!data||!data.fatal)return;
      if(data.type===Hls.ErrorTypes.MEDIA_ERROR){try{hls.recoverMediaError();return}catch(err){}}
      if(data.type===Hls.ErrorTypes.NETWORK_ERROR&&data.details&&String(data.details).includes('frag')){try{hls.startLoad();return}catch(err){}}
      fail('This stream did not start.');
    });
  }else if(video.canPlayType('application/vnd.apple.mpegurl')){
    video.src=url;video.play().catch(()=>{});
  }else return fail('This browser cannot play live streams.');
  clearTimeout(stallTimer);
  stallTimer=setTimeout(()=>{if(video.readyState<3)fail('Stream is taking too long.')},12000);
  clearInterval(watchTimer);
  watchTimer=setInterval(()=>{
    if(!current||video.paused||video.ended)return;
    if(video.currentTime>lastTime+0.2){lastTime=video.currentTime;stallCount=0;setBuffer(false);
      if(goodStream[current.id]!==streamIndex){goodStream[current.id]=streamIndex;save()}}
    else if(video.readyState<3){stallCount++;setBuffer(true,'Buffering…');
      if(stallCount===3&&hls){try{hls.startLoad()}catch(e){}}
      if(stallCount>=8)fail('Stream stopped.')}
  },1000);
}
function tryNext(reason){
  if(!current)return;
  if(settings.autoSwitch){
    for(let i=0;i<current.streams.length;i++){
      const next=(streamIndex+1+i)%current.streams.length;
      if(!triedStreams.has(next)){streamIndex=next;$('#playerNote').textContent=reason+' Trying next stream…';startStream();return}
    }
  }
  clearInterval(watchTimer);setBuffer(false);$('#liveBadge').hidden=true;
  $('#playerOverlay').style.display='flex';
  $('#overlayTitle').textContent=current.name+' is offline';
  $('#overlayText').textContent='This channel may be region-locked or temporarily offline. Try another channel, or retry in a little while.';
  $('#overlayPlay').textContent='Retry '+current.name;
  $('#overlayPlay').onclick=()=>play(current,false);
  $('#playerNote').textContent=reason+' No more streams for this channel.';
}
function updateFav(){const on=current&&favorites.has(current.id);$('#favBtn').textContent=on?'♥':'♡';$('#favBtn').classList.toggle('on',!!on)}
video.addEventListener('playing',()=>{setBuffer(false);clearTimeout(stallTimer);$('#liveBadge').hidden=!settings.badge||!!document.fullscreenElement});
video.addEventListener('waiting',()=>setBuffer(true,'Buffering…'));
document.addEventListener('fullscreenchange',()=>{
  $('#liveBadge').hidden=!settings.badge||!!document.fullscreenElement;
  if(!document.fullscreenElement&&screen.orientation&&screen.orientation.unlock)try{screen.orientation.unlock()}catch(e){}
});

document.querySelectorAll('.tab').forEach(t=>t.onclick=()=>{
  view=t.dataset.view;shown=60;
  document.querySelectorAll('.tab').forEach(x=>x.classList.toggle('active',x===t));
  if(view==='pakistan'){country='PK';$('#countrySelect').value='PK'}
  if(view==='world'&&country==='PK'){country='';$('#countrySelect').value=''}
  applyFilters();
});
$('#countrySelect').onchange=e=>{country=e.target.value;shown=60;view=country==='PK'?'pakistan':'world';document.querySelectorAll('.tab').forEach(x=>x.classList.toggle('active',x.dataset.view===view));applyFilters()};
let searchTimer;
$('#searchInput').addEventListener('input',e=>{
  $('#searchClear').hidden=!e.target.value;
  clearTimeout(searchTimer);
  searchTimer=setTimeout(()=>{query=e.target.value.trim();shown=60;applyFilters()},120);
});
$('#searchInput').addEventListener('keydown',e=>{if(e.key==='Enter'&&filtered[0])play(filtered[0],true)});
$('#searchClear').onclick=()=>{$('#searchInput').value='';$('#searchClear').hidden=true;query='';shown=60;applyFilters();$('#searchInput').focus()};
$('#loadMore').onclick=()=>{shown+=60;render()};
new IntersectionObserver(es=>{if(es[0].isIntersecting&&filtered.length>shown){shown+=60;render()}}).observe($('#sentinel'));
$('#favBtn').onclick=()=>{if(!current)return;favorites.has(current.id)?favorites.delete(current.id):favorites.add(current.id);save();updateFav();if(view==='favorites'&&!query)applyFilters()};
$('#retryBtn').onclick=()=>{if(current){triedStreams=new Set();startStream()}};
$('#nextStreamBtn').onclick=()=>{const a=settings.autoSwitch;settings.autoSwitch=true;tryNext('Switching stream.');settings.autoSwitch=a};
$('#fullBtn').onclick=async()=>{
  const box=$('#playerBox');
  try{
    if(document.fullscreenElement){await document.exitFullscreen();return}
    if(box.requestFullscreen)await box.requestFullscreen();
    else if(video.webkitEnterFullscreen){video.webkitEnterFullscreen();return}
    if(screen.orientation&&screen.orientation.lock)await screen.orientation.lock('landscape').catch(()=>{});
  }catch(e){if(video.webkitEnterFullscreen)video.webkitEnterFullscreen()}
};
$('#brandHome').onclick=e=>{e.preventDefault();window.scrollTo({top:0,behavior:'smooth'})};

/* Settings */
function applySettingsUI(){
  document.querySelectorAll('#qualitySeg button').forEach(b=>b.classList.toggle('active',b.dataset.q===settings.quality));
  document.querySelectorAll('#bufferSeg button').forEach(b=>b.classList.toggle('active',b.dataset.b===settings.buffer));
  $('#autoSwitch').checked=!!settings.autoSwitch;
  $('#badgeToggle').checked=!!settings.badge;
  $('#liveBadge').hidden=!settings.badge||!!document.fullscreenElement;
}
function openSettings(open){$('#settingsSheet').hidden=!open;$('#sheetBackdrop').hidden=!open;document.body.classList.toggle('sheet-open',open)}
$('#settingsBtn').onclick=()=>openSettings(true);
$('#settingsClose').onclick=()=>openSettings(false);
$('#sheetBackdrop').onclick=()=>openSettings(false);
document.querySelectorAll('#qualitySeg button').forEach(b=>b.onclick=()=>{settings.quality=b.dataset.q;save();applySettingsUI();if(current)startStream()});
document.querySelectorAll('#bufferSeg button').forEach(b=>b.onclick=()=>{settings.buffer=b.dataset.b;save();applySettingsUI();if(current)startStream()});
$('#autoSwitch').onchange=e=>{settings.autoSwitch=e.target.checked;save()};
$('#badgeToggle').onchange=e=>{settings.badge=e.target.checked;save();applySettingsUI()};
$('#clearHistory').onclick=()=>{favorites.clear();recent=[];goodStream={};save();updateFav();applyFilters()};
init();
