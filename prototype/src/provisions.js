// A section key is scoped to one code. Page-local keys preserve unnumbered material.
const blocks=new Map(),sections=new Map(),pageBlocks={},ambiguous=new Set()
const edition={g:'2026-10-05',p:'2026-11-09',z:'2026-06-30',h:'2022-05-09'}
const token=b=>b.c+'/'+b.id
const address=b=>'#code/'+(b.editionDate||edition[b.c])+'/'+token(b)
const editionStreams={},editionBlocks={},editionSections={}
let editionsInitialized=false,publicHistoryCache=null

function buildEditionEntry(c,edDate,ed){
 if(!ed||!Array.isArray(ed.provisions)){
  const bMap=new Map(),sMap=new Map()
  for(const b of (streams[c]||[])){
   bMap.set(b.id,b)
   if(b.num){bMap.set(b.num,b);sMap.set(b.num,b)}
  }
  editionStreams[c][edDate]=streams[c]||[]
  editionBlocks[c][edDate]=bMap
  editionSections[c][edDate]=sMap
  return
 }
 const edStream=[],bMap=new Map(),sMap=new Map()
 let current=null
 ed.provisions.forEach((p,idx)=>{
  const id=String(p.blockId||('p1-b'+(idx+1)))
  const pageNum=Number(p.pageNum)||1
  const text=String(p.text||'')
  const num=p.provisionNum!==undefined?(p.provisionNum||''):(provision(c,pageNum,text)||'')
  const kind=p.kind!==undefined?(p.kind||''):(/^(?:CHAPTER |APPENDIX |ARTICLE |Article \d|Chapter \d|\d+\. [A-Z]{3})/.test(text)?'chapter':(/^\d+ (?:Revised|Amended|Approved|Added|Adopted|Deleted|Changed|Inserted)\b/i.test(text)?'note':''))
  if(kind==='chapter'||kind==='boundary')current=null
  const b={c,n:pageNum,id,num,text,kind,parts:[],owner:p.ownerNum||'',editionDate:edDate}
  if(num){
   current=b
   sMap.set(id,b);sMap.set(num,b)
   bMap.set(num,b)
  }
  if(b.owner&&sMap.has(b.owner)&&kind!=='note'){
   sMap.get(b.owner).parts.push(b)
  }else if(!b.owner&&current&&kind!=='note'){
   current.parts.push(b);b.owner=current.num
  }
  edStream.push(b)
  bMap.set(id,b)
 })
 editionStreams[c][edDate]=edStream
 editionBlocks[c][edDate]=bMap
 editionSections[c][edDate]=sMap
}

function ensureEditionsBuilt(){
 if(editionsInitialized||typeof shared==='undefined')return
 editionsInitialized=true
 for(const c of codes){
  editionStreams[c]={}
  editionBlocks[c]={}
  editionSections[c]={}
  const eds=shared[c]?.editions||{}
  if(!Object.keys(eds).length){
   buildEditionEntry(c,edition[c],{editionDate:edition[c],status:'effective',provisions:null})
  }else{
   for(const [edDate,ed] of Object.entries(eds))buildEditionEntry(c,edDate,ed)
  }
 }
}

function getCollectionEditions(c){
 ensureEditionsBuilt()
 const map=new Map()
 const eds=typeof shared!=='undefined'?(shared[c]?.editions||{}):{}
 for(const [date,ed] of Object.entries(eds)){
  map.set(date,{...ed,editionDate:ed.editionDate||date})
 }
 if(!map.has(edition[c])){
  map.set(edition[c],{editionDate:edition[c],status:'effective',approvalDate:null,effectiveDate:null,enactingAuthority:null,renumberAliases:{},priorLinks:{},provisions:null})
 }
 if(publicHistoryCache&&Array.isArray(publicHistoryCache.editions)){
  for(const srvEd of publicHistoryCache.editions){
   if(srvEd.collectionCode!==c||!srvEd.editionDate)continue
   const prev=map.get(srvEd.editionDate)||{editionDate:srvEd.editionDate,renumberAliases:{},priorLinks:{},provisions:null}
   map.set(srvEd.editionDate,{
    ...prev,
    status:srvEd.editionStatus||srvEd.status||prev.status,
    approvalDate:srvEd.approvalDate??prev.approvalDate??null,
    effectiveDate:srvEd.effectiveDate??prev.effectiveDate??null,
    enactingAuthority:srvEd.enactingAuthority??prev.enactingAuthority??null,
   })
  }
 }
 return [...map.values()].sort((a,b)=>String(b.editionDate).localeCompare(String(a.editionDate)))
}

function getEditionInfo(c,date){
 const list=getCollectionEditions(c)
 return list.find(e=>e.editionDate===date)||null
}

function activeEditionDate(c){
 const list=getCollectionEditions(c)
 const eff=list.find(e=>e.status==='effective')
 if(eff)return eff.editionDate
 return (typeof shared!=='undefined'&&shared[c]?.activeEdition)||edition[c]
}

function adoptedPendingEditions(c){
 return getCollectionEditions(c).filter(e=>e.status==='adopted_pending_effective')
}

function resolveEditionBlock(c,date,rawId){
 ensureEditionsBuilt()
 if(!codes.includes(c)||!date||!rawId)return null
 const ed=getEditionInfo(c,date)
 if(!ed)return null
 const bMap=editionBlocks[c]?.[date]
 const sMap=editionSections[c]?.[date]
 const direct=bMap?.get(rawId)||sMap?.get(rawId)||(ed.provisions===null?blocks.get(c+'/'+rawId):null)
 if(direct)return {block:direct,editionDate:date,redirectedFrom:null}

 const renTarget=ed.renumberAliases?.[rawId]||ed.renumberAliases?.[c+'/'+rawId]
 if(renTarget){
  const clean=String(renTarget).includes('/')?String(renTarget).split('/').slice(1).join('/'):String(renTarget)
  const hit=bMap?.get(clean)||sMap?.get(clean)||(ed.provisions===null?blocks.get(c+'/'+clean):null)
  if(hit)return {block:hit,editionDate:date,redirectedFrom:rawId}
 }

 const aliasTarget=ed.aliases?.[c+'/'+rawId]||ed.aliases?.[rawId]||(typeof shared!=='undefined'?(shared[c]?.aliases?.[c+'/'+rawId]||shared[c]?.aliases?.[rawId]):null)
 if(aliasTarget){
  const clean=String(aliasTarget).includes('/')?String(aliasTarget).split('/').slice(1).join('/'):String(aliasTarget)
  const hit=bMap?.get(clean)||sMap?.get(clean)||(ed.provisions===null?blocks.get(c+'/'+clean):null)
  if(hit)return {block:hit,editionDate:date,redirectedFrom:rawId}
 }

 if(ed.provisions===null){
  const baseAlias=aliases.get(c+'/'+rawId)
  if(baseAlias)return {block:baseAlias,editionDate:date,redirectedFrom:rawId}
 }
 return null
}
function provision(c,n,s){
 if(c==='g'&&n>=8&&n<99)return s.match(/^(\d{1,2}(?:-\d{1,3})+)(?:\.|\s|$)/)?.[1]
 if(c==='p'&&n>=4)return s.match(/^([A-F\d]{1,2}-\d+-\d+[A-Z]?)\.?\s+[A-Z]/)?.[1]
 if(c==='h'&&n>=4&&n<42)return s.match(/^(\d-\d+-\d+)\.?(?:\s|$)/)?.[1]
 if(c==='z'&&n>=15&&n<130)return s.match(/^([2-9]\d{3}(?:\.\d+)?)\.?\s+[A-Z(]/)?.[1]
}
for(const c of codes){
 let current=null
 pages[c].forEach((raw,index)=>{
  const n=index+1,items=pageBlocks[c+n]=[]
  let para=[],num='',kind=''
  function flush(){
   if(!para.length)return
   const text=para.join(' '),key=c+'/'+num
   if(kind==='chapter'||kind==='boundary')current=null
   const id=num&&!blocks.has(key)?num:'p'+n+'-b'+(items.length+1)
   const b={c,n,id,num,text,kind,parts:[]}
   if(num){
    if(sections.has(key))ambiguous.add(key)
    current=b
    sections.set(key,b)
   }
   if(current&&kind!=='note'){current.parts.push(b);b.owner=current.num}
   items.push(b);blocks.set(token(b),b)
   para=[];num='';kind=''
  }
  for(const line of raw.split('\n')){
   const s=tidy(line)
   if(!s){flush();continue}
   if(s===String(n)||/^Town of Provincetown(?: General By-Laws| Harbor Regulations|, Massachusetts – Zoning By-laws)\s*(?:Page )?\d*$/i.test(s))continue
   const ref=provision(c,n,s)
   const chapter=/^(?:CHAPTER |APPENDIX |ARTICLE |Article \d|Chapter \d|\d+\. [A-Z]{3})/.test(s)
   const note=/^\d+ (?:Revised|Amended|Approved|Added|Adopted|Deleted|Changed|Inserted)\b/i.test(s)
   const list=/^(?:(?:[a-zA-Z]|\d{1,3})[.)]\s|\([a-zA-Z0-9]+\)|[•–] )/.test(s)
   if(ref||chapter||list||note||/[.:;!?]$/.test(para.at(-1)||''))flush()
   if(ref)num=ref
   if(chapter||note)kind=chapter?'chapter':'note'
   para.push(s)
   if(chapter||note||(ref&&c==='p')||/^[A-Z][A-Z ,.&/-]{4,}$/.test(s))flush()
  }
  flush()
  if(!items.length){para=[tidy(raw)];flush()}
 })
}
function resolve(b,number,before,after){
 const near=before.slice(-95)
 if(/(?:charter|Massachusetts General Laws|M\.?G\.?L\.?|CMR)\b[^.;]{0,55}$/i.test(near)&&!/(?:by-?laws?|regulations)\s*$/i.test(near))return
 let c=b.c
 const context=near.slice(-45)+' '+after.slice(0,42).split(/[.,;]/)[0]
 if(/general by-?laws?/i.test(context))c='g'
 else if(/zoning by-?laws?/i.test(context))c='z'
 else if(/harbor regulations/i.test(context))c='h'
 else if(/parking and traffic/i.test(context))c='p'
 if(/^\d{4}/.test(number)){
  if(c!=='z'||(!/(?:§|sections?|arts?\.?|article|under|see|by-?law|and|or|through|,|to)\s*$/i.test(near)&&!/^\d{4}/.test(near.trim())))return
 }else if(!/(?:sections?|§|by-?laws?|see|under|per|through|and|or|,|to|chapter|regulations?|subsections?|paragraphs?)\s*$/i.test(near)&&!/^\s*$/.test(near)&&!/^\s*\.{3}/.test(after))return
 const key=c+'/'+number
 if(key===b.c+'/'+b.owner||ambiguous.has(key))return
 return sections.get(key)
}
function* references(b){
 const s=b.text
 for(const m of s.matchAll(/\b(?:[A-F0-9]{1,2}(?:-\d{1,3})+[A-Z]?|[2-9]\d{3}(?:\.\d+)?)\b/g)){
  if(!m.index&&b.num)continue
  const target=resolve(b,m[0],s.slice(0,m.index),s.slice(m.index+m[0].length))
  if(target)yield {target,m}
 }
}
function linked(b,q=''){
 const s=b.text
 let last=0,html=''
 for(const {target,m} of references(b)){
  html+=mark(s.slice(last,m.index),q)+`<a class="xref wb-link" data-ref="${token(target)}" href="${address(target)}" title="Preview ${collections[target.c][1]} § ${target.num}">${mark(m[0],q)}</a>`
  last=m.index+m[0].length
 }
 return html+mark(s.slice(last),q)
}
const chainIcon='<svg width="17" height="17" stroke-width="1.8" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7 .5l4-4a5 5 0 0 0-7-7l-2 2M14 11a5 5 0 0 0-7-.5l-4 4a5 5 0 0 0 7 7l2-2"/></svg>'
function blockHTML(b,q='',preview=false){
 let html=linked(b,q)
 const heading=b.kind==='chapter'||(b.num&&((b.c==='g'&&b.num.split('-').length===2)||b.c==='p'||(b.c==='z'&&b.text.length<60)))
 if(b.num)html=html.replace(new RegExp('^'+b.num.replaceAll('.','\\.')+'\\.?'),'<strong>$&</strong>')
 if(b.c==='g'&&b.num==='4-1-1')html=html.replace('p.m.4','p.m.<sup>4</sup>')
 return `<div class="block wb-passage" ${heading||b.kind?`data-kind="${heading?'heading':b.kind}"`:''} ${preview?'':'id="block-'+b.id+'"'}><div>${html}</div>${preview?'':`<a class="permalink wb-permalink" href="${address(b)}" aria-label="Copy link to ${b.num?'section '+b.num:'block '+b.id}" title="Copy block link">${chainIcon}</a>`}</div>`
}
function sectionBlocks(b){
 const list=[...b.parts]
 if(b.num&&b.num.includes('-')){
  for(const x of sections.values())if(x.c===b.c&&x.num.startsWith(b.num+'-'))list.push(...x.parts)
 }
 return list
}
const modal=document.createElement('dialog')
modal.className='wb-dialog'
modal.setAttribute('aria-label','Referenced section')
document.body.append(modal)
let trail=[],restore=null,activeBlock=null,activePage='',openCodes=new Set(),lastHash=''
function previewBlock(b){
 modal.innerHTML=`<header><div><small>${collections[b.c][1]} · ${collections[b.c][2]}</small><h2>Section ${b.num}</h2></div><button class="wb-button" autofocus>Close</button></header><div class="excerpt wb-scroll">${sectionBlocks(b).map(x=>blockHTML(x,'',true)).join('')}</div><footer class="dialogend"><small>Archived text · Unreviewed</small><a class="wb-button" data-kind="primary" href="${address(b)}">Open in context @arrow-right@</a></footer>`
 decorateGroups(modal.querySelector('.excerpt'),sectionBlocks(b))
 modal.querySelector('button').onclick=()=>modal.close()
 modal.querySelector('.dialogend a').onclick=()=>{
  trail.push({label:activeBlock?.num?'§ '+activeBlock.num:activePage,hash:location.hash||'#library',y:scrollY})
  modal.close()
 }
 if(!modal.open)modal.showModal();modal.querySelector('.excerpt').scrollTop=0
}
modal.onclick=e=>{if(e.target===modal)modal.close()}
document.addEventListener('click',async e=>{
 if(e.ctrlKey||e.metaKey||e.shiftKey||e.altKey)return
 const a=e.target.closest('a')
 if(!a)return
 if(a.matches('.xref')){e.preventDefault();previewBlock(blocks.get(a.dataset.ref))}
 if(a.matches('.permalink')){
  e.preventDefault()
  try{await navigator.clipboard.writeText(shareURL(a.hash.slice(1)));a.textContent='✓';setTimeout(()=>a.innerHTML=chainIcon,1500)}
  catch{prompt('Copy this link',shareURL(a.hash.slice(1)))}
 }
 if(a.dataset.crumb!==undefined){
  const i=Number(a.dataset.crumb);restore=trail[i];trail.length=i
 }
})
function sectionList(c,p){
 const entries=[...sections.values()].filter(b=>b.c===c&&titleAt(c,b.n)===titleAt(c,p)&&!ambiguous.has(token(b)))
 if(!entries.length)return ''
 return '<div class="sectionlinks">'+entries.map(b=>{
 const name=b.text.slice(b.num.length).replace(/^\.?\s*/,'').split('. ')[0]
 const short=name.length>40?name.slice(0,37)+'…':name
 return `<a ${activeBlock?.id===b.id?'class="current" aria-current="location"':''} href="${address(b)}"><b>${b.num}</b> ${escapeHTML(short)}</a>`
 }).join('')+'</div>'
}
function sidebar(c,n){
 return `<aside id="collections-tree" class="tree wb-rail" data-fill aria-label="Code collections"><div class="wb-rail-head"><h2>Collections</h2><a class="wb-link wb-small" href="#catalog">Full index</a><button class="tree-close wb-button wb-drawer" data-size="compact">Close</button></div>${codes.map(k=>{
 const [icon,name]=collections[k],expanded=openCodes.has(k)
 return `<section class="branch wb-branch"><button class="branchbtn" data-code="${k}" aria-expanded="${expanded}">${icon}<b>${name}</b>@chevron-right@</button><div class="branchbody wb-scroll">${topics[k].map(([p,title])=>`<a href="${href(k,p)}" class="topic${k===c&&titleAt(c,n)===title?' selected" aria-current="true':''}">${title}</a>${k===c&&titleAt(c,n)===title?sectionList(c,p):''}`).join('')}</div></section>`
 }).join('')}</aside>`
}
function shell(c,n,content,label,target){
 if(c)openCodes.add(c)
 activeBlock=target
 activePage=c?titleAt(c,n):label
 const trailHTML=trail.map((x,i)=>`<a class="wb-link" data-crumb="${i}" href="${escapeHTML(x.hash).replaceAll('"','&quot;')}">${escapeHTML(x.label)}</a> <span>›</span> `).join('')
 const item=c?topics[c].filter(([p])=>p<=n).at(-1):null
 view.innerHTML=`<div class="workspace wb-reader"><button class="drawer wb-button wb-drawer" aria-expanded="false" aria-controls="collections-tree">@book-open@ Collections</button>${sidebar(c,n)}<div class="workspacebody"><div class="crumbs wb-path" data-sticky><a class="wb-link" href="#catalog">Library</a><span>›</span>${trailHTML}${c?`<a class="wb-link" href="${href(c,1)}">${collections[c][1]}</a><span>›</span><a class="topiccrumb wb-link" href="${href(c,item[0])}">${item[1]}</a><b class="sectioncrumb"></b>`:label}</div>${content}</div></div>`
 const drawer=$('.drawer'),tree=$('.tree')
 tree.querySelector('.tree-close').onclick=()=>drawer.click()
 drawer.onclick=()=>{
  const shown=tree.toggleAttribute('data-open')
  drawer.setAttribute('aria-expanded',shown)
  if(!shown){drawer.focus();return}
  tree.querySelector('.tree-close')?.focus({preventScroll:true})
  const sel=$('.tree .current')||$('.tree .selected')
  if(sel)sel.closest('.branchbody').scrollTop=sel.offsetTop-70
 }
 $('.workspace').addEventListener('keydown',e=>{
  if(e.key==='Escape'&&tree.hasAttribute('data-open'))drawer.click()
 })
 view.querySelectorAll('.branchbtn').forEach(el=>el.onclick=()=>{
  const k=el.dataset.code,opening=!openCodes.has(k)
  if(opening)openCodes.add(k);else openCodes.delete(k)
  el.setAttribute('aria-expanded',opening)
  if(opening&&c!==k){goTo(href(k,1).slice(1))}
 })
 const selected=$('.tree .current')||$('.tree .selected')
 // Show the open topic too, unless its sections are too many to fit.
 if(selected){
  const box=selected.closest('.branchbody'),topic=$('.tree .selected')||selected
  box.scrollTop=selected.offsetTop-topic.offsetTop<box.clientHeight-80?topic.offsetTop-8:selected.offsetTop-85
 }
}
