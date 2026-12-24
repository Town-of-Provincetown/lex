const pages=PAGES_JSON
const figures=IMAGE_URLS
const codes=['g','z','p','h']
const collections={g:docs[1],z:docs[2],p:docs[0],h:docs[3]}
collections.p[4]=parking.split('#')[0]
const topics={
 g:[[1,'Legislative history'],[8,'Interpretation & adoption'],[9,'Penalties & enforcement'],[11,'Public documents'],[12,'Town meeting & elections'],[15,'Town boards'],[20,'Finance, employment & fees'],[26,'Domestic partnerships'],[27,'Business licensing'],[32,'Specific business regulations'],[37,'Signs & building regulations'],[46,'Wetlands protection'],[55,'Prohibited activities'],[77,'Water use restrictions'],[79,'Local historic district'],[90,'Trees'],[94,'Climate policy'],[95,'Blighted properties'],[99,'Schedule A · Fines']],
 z:[[1,'Adoption history'],[5,'Definitions'],[15,'District regulations'],[16,'Seashore district'],[24,'Health care overlay district'],[43,'General requirements'],[49,'Special regulations'],[63,'Administration'],[67,'Growth management'],[72,'Wireless towers & facilities'],[88,'Ground-mounted solar'],[92,'Shank Painter district'],[123,'Tier-specific design standards'],[127,'District administration'],[129,'District zoning map'],[130,'Amendments']],
 p:[[1,'Revisions'],[4,'Definitions'],[6,'Public officials'],[11,'Snow removal'],[12,'Parking restrictions'],[20,'Resident parking'],[21,'EV charging & idle fees'],[22,'Fees & fines'],[24,'Parking permits'],[31,'Municipal parking lots'],[33,'Vehicle operation'],[35,'Speed limits & stop signs'],[39,'Bicycles & scooters'],[42,'Traffic rules'],[47,'Curb cuts'],[48,'MacMillan Pier parking'],[50,'Traffic hearings'],[51,'State statutes & procedures'],[54,'Bicycle regulations'],[57,'Street occupancy permits']],
 h:[[1,'Amendments'],[3,'MacMillan Pier'],[8,'Use of the pier'],[11,'Public access & parking'],[13,'Passenger vessels'],[14,'Commercial dockage'],[20,'Seafood handling'],[21,'Pollution & enforcement'],[23,'Dinghy dock'],[25,'Live-aboards'],[26,'Mooring rules'],[27,'Mooring permits & fees'],[30,'Mooring equipment'],[33,'Rentals & anchorage'],[36,'Provincetown Harbor'],[37,'Beaches'],[38,'West End ramp'],[42,'Fee schedules'],[51,'Wait list procedures'],[55,'Pier map']]
}
const $=x=>document.querySelector(x),form=$('#find'),input=form.querySelector('input')
const escapeHTML=x=>x.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
const tidy=x=>x.replace(/\s+/g,' ').trim()
const titleAt=(c,n)=>topics[c].filter(([p])=>p<=n).at(-1)[1]
const slug=t=>t.toLowerCase().replace(/[^a-z0-9]+/g,'-')
const href=(c,n)=>'#read/'+c+'/'+slug(titleAt(c,n))
function outline(c){
 const [icon,name,date,count]=collections[c]
 const eds=typeof getCollectionEditions==='function'?getCollectionEditions(c):[]
 const extraEds=eds.filter(e=>e.editionDate!==edition[c]||e.status!=='effective')
 const edLinks=extraEds.length?`<div class="catalog-editions">${extraEds.map(e=>{
  const firstId=(editionStreams[c]?.[e.editionDate]?.[0]?.id)||streams[c]?.[0]?.id||'p1-b1'
  const label=e.status==='adopted_pending_effective'?`Adopted (effective ${e.effectiveDate||e.editionDate})`:(e.status==='superseded'?`Archived ${e.editionDate}`:`Effective ${e.editionDate}`)
  return `<a class="topic row between" href="#code/${escapeHTML(e.editionDate)}/${c}/${escapeHTML(firstId)}"><span>${escapeHTML(label)}</span></a>`
 }).join('')}</div>`:''
 return `<section class="book wb-card"><a class="booktop row" href="${href(c,1)}">
 <svg class="collection-print" aria-hidden="true" viewBox="0 0 180 88"><use href="#print-${c}"/></svg><span class="ico">${icon}</span><span><h2>${name}</h2><small>${date}</small></span><span class="open-book" aria-hidden="true">→</span></a>${edLinks}${topics[c].map(([p,title])=>`<a class="topic row between" href="${href(c,p)}"><span>${title}</span></a>`).join('')}</section>`
}
function home(){
 view.innerHTML=`<section class="hero" data-slot="heading">SKYLINE<div class="intro"><h1>Municipal code library</h1><p>Provincetown, Massachusetts &nbsp; · &nbsp; 4 collections</p></div></section>
 <div class="quick row"><b>Quick links</b>${[['Resident parking','p/20'],['EV charging','p/21'],['Mooring permits','h/27'],['Wetlands','g/46'],['Zoning map','z/129'],['Quahog size test','lab']].map(([t,u])=>`<a href="${u==='lab'?'#lab':href(u[0],+u.slice(2))}">${t}</a>`).join('')}</div>
 <label class="jump">Browse by collection<select id="jump"><option value="">All collections</option>${codes.map(c=>'<option value="'+c+'">'+collections[c][1]+'</option>').join('')}</select></label>
 <div class="catalog panel wb-grid">${codes.map(c=>outline(c)).join('')}</div>`
 $('#jump').onchange=e=>document.querySelectorAll('.catalog .book').forEach((el,i)=>el.hidden=!!e.target.value&&codes[i]!==e.target.value)
}
const terms=q=>[...new Set(tidy(q.toLowerCase().replace(/§/g,'').replace(/[–—]/g,'-')).split(' ').filter(Boolean))]
function mark(s,q){
 let w=terms(q).map(t=>t.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).sort((a,b)=>b.length-a.length)
 if(!w.length)return escapeHTML(s)
 let r=new RegExp('('+w.join('|')+')','ig')
 return s.split(r).map((v,i)=>i%2?'<mark>'+escapeHTML(v)+'</mark>':escapeHTML(v)).join('')
}
let lastResult=''
function search(q,filter=''){
 syncReader=null
 activeBlock=null
 const filterFocused=document.activeElement.matches('.filters a')
 const w=terms(q),phrase=w.join(' '),hits=[]
 for(const r of rows){
  if(!w.length||!w.every(x=>r.low.includes(x)))continue
  const pos=r.low.indexOf(phrase),first=pos>=0?pos:r.low.indexOf(w[0])
  const score=(r.b.num===phrase?200:0)+(pos>=0?50:0)+(first===0?10:0)
  hits.push({...r,first,score})
 }
 if(phrase==='411')for(const c of codes){
  const b=sections.get(c+'/4-1-1')
  if(b&&!hits.some(hit=>hit.b===b))hits.push({b,first:0,score:250})
 }
 hits.sort((a,b)=>b.score-a.score)
 const list=hits.filter(r=>!filter||r.b.c===filter),url=encodeURIComponent(q)
 const counts=Object.fromEntries(codes.map(c=>[c,0]))
 for(const {b} of hits)counts[b.c]++
 const scope=filter?collections[filter][1]:'All collections'
 const summary=list.length+' matching passage'+(list.length===1?'':'s')
 const filters=['',...codes].map(c=>`
  <a class="wb-result" href="#search/${url}/${c}" ${filter===c?'aria-current="true"':''}>
   ${c?collections[c][0]:'@book-open@'}<span>${c?collections[c][1]:'All collections'}</span>
   <b>${c?counts[c]:hits.length}</b>
  </a>`).join('')
 const results=list.map(({b,first})=>{
  const {c,n,text}=b,start=Math.max(0,first-82),num=b.owner||b.num
  return `<a class="hit wb-result" href="#match/${token(b)}/${url}/${filter}">
   <small class="row">${collections[c][0]}${collections[c][1]}${num?`<strong>§ ${escapeHTML(num)}</strong>`:''}</small>
   <h3>${mark(titleAt(c,n),q)}</h3>
   <p>${start?'…':''}${mark(text.slice(start,start+235),q)}${text.length>start+235?'…':''}</p>
   <span class="open-hit" aria-hidden="true">@arrow-right@</span>
  </a>`
 }).join('')
 const empty=`<div class="search-empty">
  <h2>No matching passages</h2>
  ${hits.length?`<p>Other collections have matches for “${escapeHTML(q)}”.</p>
    <a class="btn wb-button" href="#search/${url}/">Search all collections (${hits.length})</a>`:
   '<p>Try fewer words or a section number such as 4-1-1.</p><button class="btn wb-button" id="edit-query">Edit search</button>'}
 </div>`
 view.innerHTML=`<div class="workspace search-workspace">
  <div class="crumbs"><a href="#catalog">@arrow-left@ Library</a><span aria-hidden="true">/</span> Search results</div>
  <aside class="panel filters" aria-label="Filter by collection"><h2>Collection</h2>${filters}</aside>
  <section class="search-list" aria-label="Search results">
   <div class="result-count"><h1>${summary}</h1><span class="muted">${scope}</span></div>
   <div class="panel results">${results||empty}</div>
  </section>
 </div>`
 $('#search-status').textContent=summary+' in '+scope
 input.setAttribute('aria-label','Search '+scope)
 const edit=$('#edit-query')
 if(edit)edit.onclick=()=>{input.focus();input.select()}
 if(filterFocused) $('.filters [aria-current]').focus({preventScroll:true})
 const panel=$('.results')
 panel.onclick=e=>{
  const hit=e.target.closest('.hit')
  if(hit&&!e.ctrlKey&&!e.metaKey&&!e.shiftKey)lastResult=hit.hash
 }
 if(lastResult){
  const previous=Array.from(panel.children).find(el=>el.hash===lastResult)
  lastResult=''
  if(previous){
   previous.focus({preventScroll:true})
   previous.scrollIntoView({block:'nearest'})
  }
 }
}
function library(hash){
 input.setAttribute('aria-label','Search all four collections')
 $('#search-status').textContent=''
 if(!hash.startsWith('match/')&&!hash.startsWith('search/'))lastResult=''
 if(modal.open)modal.close()
 if(!restore&&trail.length&&trail.at(-1).hash===('#'+(hash||'library')))restore=trail.pop()
 if(!hash.startsWith('code/')&&!restore)trail=[]
 lastHash=hash
 if(hash.startsWith('read/')){
  const [,k,topic]=hash.split('/')
  input.value=''
  if(codes.includes(k))return read(k,topics[k].find(([,name])=>slug(name)===topic)?.[0]||1)
 }
 if(hash.startsWith('match/')){
  const [,k,id,encoded,scope]=hash.split('/')
  let q=''
  try{q=decodeURIComponent(encoded)}catch{}
  const b=blocks.get(k+'/'+id)
  if(b){
   input.value=q
   if(codes.includes(scope))input.setAttribute('aria-label','Search '+collections[scope][1])
   return read(k,b.n,q,codes.includes(scope)?scope:'',b)
  }
 }
 if(hash.startsWith('code/')){
  const [,date,k,...rest]=hash.split('/')
  const id=rest.join('/')
  input.value=''
  const resolved=typeof resolveEditionBlock==='function'?resolveEditionBlock(k,date,id):null
  if(resolved)return read(k,resolved.block.n,'','',resolved.block,date,resolved.redirectedFrom)
  const b=blocks.get(k+'/'+id)
  if(b&&date===edition[k])return read(k,b.n,'','',b,date,null)
  view.innerHTML='<p>That block is unavailable in this edition. <a class="link" href="#catalog">Browse the index</a></p>';return
 }
 if(hash==='catalog'){input.value='';return home()}
 let [c,num,term='',scope='']=hash.split('/')
 if(c==='search'){scope=term;term=num||''}
 if(!codes.includes(scope))scope=''
 try{query=decodeURIComponent(term)}catch{query=''}
 input.value=query
 if(c==='search'&&query)search(query,scope)
 else if(codes.includes(c)&&pages[c][+num-1]!==undefined)read(c,+num,query,scope)
 else if(/^section[1-4]$/.test(c))read('p',21,'4-10-'+c.at(-1),'')
 else read("g",12,"","")
 if(typeof renderResumeBanner==='function')renderResumeBanner()
}
let timer
function submit(){
 clearTimeout(timer)
 const q=tidy(input.value)
 if(!q && window.woodblockKit?.embedded){
  window.woodblockKit.replaceHash('catalog')
  return
 }
 const parts=location.hash.split('/')
 const code=parts[0]==='#search'?parts[2]:parts[0]==='#match'?parts[4]:''
 const scope=codes.includes(code)?code:''
 const dest=q?'#search/'+encodeURIComponent(q)+(scope?'/'+scope:''):'#library'
 if(location.hash.startsWith('#search/'))history.replaceState(null,'',dest)
 else if(location.hash!==dest){location.hash=dest;return}
 scrollTo(0,0);if(q)search(q,scope);else read("g",12,"","")
}
form.onsubmit=e=>{e.preventDefault();submit()}
input.oninput=()=>{clearTimeout(timer);timer=setTimeout(submit,135)}
window.addEventListener('hashchange',()=>clearTimeout(timer))
document.addEventListener('keydown',e=>{if(e.key==='/'&&!e.target.matches('input,textarea')){e.preventDefault();input.focus();input.select()}})
