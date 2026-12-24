'use strict';
const $=s=>document.querySelector(s);
const CATS=[['all','All'],['news','News'],['entertainment','Entertainment'],['general','General'],['sports','Sports'],['kids','Kids'],['music','Music'],['movies','Movies'],['religious','Religious'],['animation','Animation'],['documentary','Documentary'],['comedy','Comedy'],['education','Education'],['lifestyle','Lifestyle'],['cooking','Cooking'],['travel','Travel']];
let channels=[],byId=new Map(),view='pakistan',cat='all',country='PK',query='',shown=60,filtered=[];
let current=null,streamIndex=0,hls=null,retryTimer=null,stallTimer=null;
let favorites=new Set(JSON.parse(localStorage.getItem('mltv_favs')||'[]'));
let recent=JSON.parse(localStorage.getItem('mltv_recent')||'[]');
const video=$('#video'),grid=$('#grid');

function save(){localStorage.setItem('mltv_favs',JSON.stringify([...favorites]));localStorage.setItem('mltv_recent',JSON.stringify(recent.slice(0,30)))}
function esc(s){return String(s||'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}
function initials(name){return name.split(/\s+/).filter(Boolean).slice(0,2).map(x=>x[0]).join('').toUpperCase()||'TV'}

async function init(){
  buildChips();
  try{
    const r=await fetch('data.json?v=1'); if(!r.ok)throw new Error(r.status);
    channels=await r.json(); byId=new Map(channels.map(c=>[c.id,c]));
    const pk=channels.filter(c=>c.country==='PK').length;
    $('#liveCount').textContent=pk+' Pakistan • '+channels.length.toLocaleString()+' world channels';
    buildCountries(); applyFilters();
    const first=channels.find(c=>c.name==='Dunya News')||channels[0];
    if(first)$('#overlayPlay').onclick=()=>play(first,true);
  }catch(e){
    $('#liveCount').textContent='Could not load channels';
    $('#empty').hidden=false;$('#empty').textContent='Channels could not load. Check internet and refresh.';
  }
}
function buildChips(){
  $('#catChips').innerHTML=CATS.map(([id,name])=>`<button type="button" class="chip${id===cat?' active':''}" data-cat="${id}">${name}</button>`).join('');
  document.querySelectorAll('[data-cat]').forEach(b=>b.onclick=()=>{cat=b.dataset.cat;shown=60;buildChips();applyFilters()});
}
function buildCountries(){
  const counts=new Map();
  channels.forEach(c=>{if(c.country)counts.set(c.country,(counts.get(c.country)||0)+1)});
  const names=new Map(channels.map(c=>[c.country,c.countryName]));
  const opts=[...counts.entries()].sort((a,b)=>(a[0]==='PK'?-1:b[0]==='PK'?1:(names.get(a[0])||a[0]).localeCompare(names.get(b[0])||b[0])));
  $('#countrySelect').innerHTML='<option value="">All countries</option>'+opts.map(([code,n])=>`<option value="${code}"${code===country?' selected':''}>${esc(names.get(code)||code)} (${n})</option>`).join('');
}
function applyFilters(){
  let list=channels;
  if(view==='pakistan')list=list.filter(c=>c.country==='PK');
  else if(view==='favorites')list=list.filter(c=>favorites.has(c.id));
  else if(view==='recent')list=recent.map(id=>byId.get(id)).filter(Boolean);
  else if(country)list=list.filter(c=>c.country===country);
  if(cat!=='all')list=list.filter(c=>(c.cats||[]).includes(cat));
  if(query){const q=query.toLowerCase();list=list.filter(c=>c.name.toLowerCase().includes(q)||c.countryName.toLowerCase().includes(q))}
  filtered=list;
  const titles={pakistan:'Pakistan Live Channels',favorites:'Favorite Channels',recent:'Recently Watched',world:country?((channels.find(c=>c.country===country)||{}).countryName||'World')+' Live Channels':'World Live Channels'};
  $('#gridTitle').textContent=titles[view];
  $('#gridCount').textContent=list.length.toLocaleString()+' channels';
  render();
}
function render(){
  const items=filtered.slice(0,shown);
  grid.innerHTML=items.map(c=>`
    <button type="button" class="card${current&&current.id===c.id?' playing':''}" data-id="${esc(c.id)}" aria-label="Watch ${esc(c.name)} live">
      <span class="logo-box">${c.logo?`<img loading="lazy" src="${esc(c.logo)}" alt="" onerror="this.outerHTML='<span class=logo-fallback>${esc(initials(c.name))}</span>'">`:`<span class="logo-fallback">${esc(initials(c.name))}</span>`}</span>
      <span class="card-name">${esc(c.name)}</span>
      <span class="card-sub"><span>${esc(c.countryName)}${c.cats&&c.cats[0]?' • '+esc(c.cats[0]):''}</span><span class="mini-live">● LIVE</span></span>
    </button>`).join('');
  grid.querySelectorAll('.card').forEach(card=>card.onclick=()=>{const c=byId.get(card.dataset.id);if(c)play(c,true)});
  $('#empty').hidden=filtered.length>0;
  $('#loadMore').hidden=filtered.length<=shown;
}
function setBuffer(on,text){$('#buffering').hidden=!on;if(text)$('#bufferText').textContent=text}
function stopHls(){clearTimeout(retryTimer);clearTimeout(stallTimer);if(hls){try{hls.destroy()}catch(e){}hls=null}video.removeAttribute('src');video.load()}
function play(channel,scroll){
  current=channel;streamIndex=0;
  recent=[channel.id,...recent.filter(id=>id!==channel.id)].slice(0,30);save();
  $('#nowName').textContent=channel.name;
  $('#nowSub').textContent=channel.countryName+((channel.cats||[]).length?' • '+channel.cats.join(', '):'')+' • Live';
  const logo=$('#nowLogo');if(channel.logo){logo.src=channel.logo;logo.hidden=false;logo.onerror=()=>logo.hidden=true}else logo.hidden=true;
  updateFav();render();
  if(scroll)$('#playerWrap').scrollIntoView({behavior:'smooth',block:'start'});
  startStream();
}
function startStream(){
  if(!current)return;
  const url=current.streams[streamIndex];
  $('#playerOverlay').style.display='none';$('#liveBadge').hidden=false;
  setBuffer(true,'Loading '+current.name+'…');
  $('#playerNote').textContent='Loading live stream '+(streamIndex+1)+' of '+current.streams.length+'…';
  stopHls();
  const fail=()=>{setBuffer(false);tryNext('This stream did not start.')};
  if(window.Hls&&Hls.isSupported()){
    hls=new Hls({enableWorker:true,lowLatencyMode:false,backBufferLength:30,maxBufferLength:30,manifestLoadingTimeOut:12000,levelLoadingTimeOut:12000,fragLoadingTimeOut:20000});
    hls.loadSource(url);hls.attachMedia(video);
    hls.on(Hls.Events.MANIFEST_PARSED,()=>{video.play().catch(()=>{});setBuffer(false);$('#playerNote').textContent='Now playing '+current.name+' live. Quality is automatic.'});
    hls.on(Hls.Events.ERROR,(e,data)=>{if(data&&data.fatal){if(data.type===Hls.ErrorTypes.NETWORK_ERROR){hls.startLoad()}else fail()}});
  }else if(video.canPlayType('application/vnd.apple.mpegurl')){
    video.src=url;video.play().catch(()=>{});
  }else fail();
  clearTimeout(stallTimer);
  stallTimer=setTimeout(()=>{if(video.readyState<3)tryNext('Stream is taking too long.')},18000);
}
function tryNext(reason){
  if(!current)return;
  if(streamIndex<current.streams.length-1){streamIndex++;$('#playerNote').textContent=reason+' Trying next stream…';startStream()}
  else{
    setBuffer(false);$('#liveBadge').hidden=true;
    $('#playerOverlay').style.display='flex';
    $('#overlayTitle').textContent=current.name+' is offline';
    $('#overlayText').textContent='This channel may be region-locked or temporarily offline. Try another channel, or retry in a little while.';
    $('#overlayPlay').textContent='Retry '+current.name;
    $('#overlayPlay').onclick=()=>{streamIndex=0;startStream()};
    $('#playerNote').textContent=reason+' No more streams for this channel.';
  }
}
function updateFav(){const on=current&&favorites.has(current.id);$('#favBtn').textContent=on?'♥':'♡';$('#favBtn').classList.toggle('on',!!on)}
video.addEventListener('playing',()=>{setBuffer(false);clearTimeout(stallTimer);$('#liveBadge').hidden=false});
video.addEventListener('waiting',()=>setBuffer(true,'Buffering…'));
video.addEventListener('error',()=>{if(current&&video.src)tryNext('Playback error.')});

document.querySelectorAll('.tab').forEach(t=>t.onclick=()=>{
  view=t.dataset.view;shown=60;
  document.querySelectorAll('.tab').forEach(x=>x.classList.toggle('active',x===t));
  if(view==='pakistan'){country='PK';$('#countrySelect').value='PK'}
  if(view==='world'&&country==='PK'){country='';$('#countrySelect').value=''}
  applyFilters();
});
$('#countrySelect').onchange=e=>{country=e.target.value;shown=60;if(country==='PK'){view='pakistan'}else{view='world'}document.querySelectorAll('.tab').forEach(x=>x.classList.toggle('active',x.dataset.view===view));applyFilters()};
let searchTimer;
$('#searchInput').oninput=e=>{clearTimeout(searchTimer);searchTimer=setTimeout(()=>{query=e.target.value.trim();shown=60;if(query&&view==='pakistan'&&!channels.some(c=>c.country==='PK'&&c.name.toLowerCase().includes(query.toLowerCase()))){view='world';country='';$('#countrySelect').value='';document.querySelectorAll('.tab').forEach(x=>x.classList.toggle('active',x.dataset.view==='world'))}applyFilters()},180)};
$('#loadMore').onclick=()=>{shown+=60;render()};
$('#favBtn').onclick=()=>{if(!current)return;favorites.has(current.id)?favorites.delete(current.id):favorites.add(current.id);save();updateFav();if(view==='favorites')applyFilters()};
$('#retryBtn').onclick=()=>{if(current)startStream()};
$('#nextStreamBtn').onclick=()=>tryNext('Switching stream.');
$('#fullBtn').onclick=()=>{const box=document.querySelector('.player-box');if(document.fullscreenElement)document.exitFullscreen();else if(box.requestFullscreen)box.requestFullscreen();else if(video.webkitEnterFullscreen)video.webkitEnterFullscreen()};
$('#brandHome').onclick=e=>{e.preventDefault();window.scrollTo({top:0,behavior:'smooth'})};
init();
