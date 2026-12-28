new ResizeObserver(([e])=>document.documentElement.style.setProperty("--wb-top",e.target.offsetHeight+"px")).observe(document.querySelector("header"))
// Source offsets remain private import metadata. The reader navigates by topic and block.
const printedIndexes={g:[2,4,5,6,7],p:[2,3],z:[3],h:[2]}
const streams={},rows=[],aliases=new Map()
for(const c of codes){
 const stream=streams[c]=[]
 for(let n=1;n<=pages[c].length;n++){
  if(printedIndexes[c].includes(n))continue
  const items=pageBlocks[c+n]
  let last=stream.length-1
  while(last>=0&&stream[last].kind==='note')last--
  const prior=stream[last],head=items[0]
  if(prior&&head&&!head.num&&!head.kind&&!prior.kind&&
     /[a-zA-Z,]$/.test(prior.text)&&/^[a-z]/.test(head.text)&&
     !topics[c].some(([start])=>start===n)){
   prior.text+=' '+head.text
   aliases.set(token(head),prior)
   if(head.owner){
    const owner=sections.get(c+'/'+head.owner)
    if(owner)owner.parts=owner.parts.filter(part=>part!==head)
   }
   stream.push(...items.slice(1))
  }else stream.push(...items)
 }
 for(const b of stream)rows.push({b,low:b.text.toLowerCase().replace(/[–—]/g,'-')})
}
let syncReader=null,scheduled=false
function scheduleSync(){
 if(scheduled)return
 scheduled=true
 requestAnimationFrame(()=>{scheduled=false;syncReader?.()})
}
addEventListener('scroll',scheduleSync,{passive:true})
addEventListener('resize',scheduleSync)
function updateNavigation(c,b){
 const path=href(c,b.n),topic=$('.topiccrumb')
 if(!topic)return
 activeBlock=b;activePage=titleAt(c,b.n)
 showReferences(b)
 const branch=document.querySelector('[data-code="'+c+'"]')?.nextElementSibling
 if(branch&&topic.hash!==path){
  topic.href=path;topic.textContent=activePage
  const old=branch.querySelector('.selected')
  old?.classList.remove('selected')
  old?.removeAttribute('aria-current')
  branch.querySelector('.sectionlinks')?.remove()
  const a=branch.querySelector('[href="'+path+'"]')
  if(a){a.classList.add('selected');a.setAttribute('aria-current','true');a.insertAdjacentHTML('afterend',sectionList(c,b.n));branch.scrollTop=a.offsetTop-50}
 }
 const num=b.owner||b.num||''
 $('.sectioncrumb').textContent=num?'› § '+num:''
 if(typeof schedulePreferencesSave==='function')schedulePreferencesSave({lastCollection:b.c,lastTopicSlug:slug(activePage),lastBlockId:b.id,lastHash:location.hash||address(b)})
 const edDate=b.editionDate||edition[c]
 const old=branch?.querySelector('.current'),link=(branch&&num)?branch.querySelector('[href="#code/'+edDate+'/'+c+'/'+num+'"]'):null
 if(old!==link){
  old?.classList.remove('current')
  old?.removeAttribute('aria-current')
  if(link){
   link.classList.add('current')
   if(link.offsetTop<branch.scrollTop||link.offsetTop+link.offsetHeight>branch.scrollTop+branch.clientHeight)branch.scrollTop=link.offsetTop-80
  }
 }
 link?.setAttribute('aria-current','location')
}
function editionBannersHTML(c,edDate,edInfo,start,redirectedFrom){
 const parts=[]
 const status=edInfo?.status||'effective'
 const effLink=href(c,1)
 if(redirectedFrom){
  parts.push(`<div class="wb-notice" role="status"><span>Section <b>${escapeHTML(redirectedFrom)}</b> was renumbered to <b>${escapeHTML(start.num||start.id)}</b> in the ${escapeHTML(edDate)} edition.</span></div>`)
 }
 if(status==='adopted_pending_effective'){
  const effDate=edInfo.effectiveDate||edDate
  const auth=edInfo.enactingAuthority?' · '+escapeHTML(edInfo.enactingAuthority):''
  const app=edInfo.approvalDate?' · Approved '+escapeHTML(edInfo.approvalDate):''
  parts.push(`<div class="edition-banner adopted wb-notice wb-row wb-between" data-kind="warn" role="status"><span><b>Adopted — effective ${escapeHTML(effDate)}</b>${auth}${app}</span><a class="wb-button" href="${effLink}">View effective edition →</a></div>`)
 }else if(status==='superseded'){
  parts.push(`<div class="edition-banner superseded wb-notice wb-row wb-between" role="status"><span><b>Superseded edition (${escapeHTML(edDate)})</b> · Historical legislative archive</span><a class="wb-button" href="${effLink}">View effective edition →</a></div>`)
 }else{
  const adopted=adoptedPendingEditions(c)[0]
  if(adopted){
   const effDate=adopted.effectiveDate||adopted.editionDate
   const firstAdoptedId=(editionStreams[c]?.[adopted.editionDate]?.[0]?.id)||start.id
   parts.push(`<div class="edition-banner adopted wb-notice wb-row wb-between" data-kind="warn" role="status"><span><b>Adopted amendment pending effective date</b> (effective ${escapeHTML(effDate)})</span><a class="wb-button" href="#code/${escapeHTML(adopted.editionDate)}/${c}/${escapeHTML(firstAdoptedId)}">View adopted text (effective ${escapeHTML(effDate)})</a></div>`)
  }
 }
 if(typeof isSignedIn==='function'&&isSignedIn()&&((syncState.document&&syncState.collection===c)||dirty(c))){
  const label=syncState.document?(escapeHTML(syncState.document.title)+' (Rev '+syncState.document.currentRevisionNumber+')'):'Local workspace draft'
  parts.push(`<div class="edition-banner proposed wb-notice wb-row wb-between" role="status"><span><b>Proposed</b> · Unapproved private draft: ${label}</span><a class="wb-link" href="#structure/${token(start)}">Open in Structure →</a></div>`)
 }
 return parts.join('')
}
function read(c,n,q='',scope='',target=null,requestedEdition=null,redirectedFrom=null){
 ensureEditionsBuilt()
 const [icon,name,baseDate,,url]=collections[c]
 const edDate=requestedEdition||activeEditionDate(c)
 const edInfo=getEditionInfo(c,edDate)
 const stream=editionStreams[c]?.[edDate]||streams[c]
 const isBaseStream=stream===streams[c]
 const seek=target||stream.find(b=>b.n>=n)||stream.at(-1)||stream[0]
 const start=(isBaseStream&&aliases.get(token(seek)))||stream.find(b=>b===seek)||stream[0]
 const dest='#search/'+encodeURIComponent(q)+'/'+scope
 let html='',current=''
 const tableText=new Map()
 if(isBaseStream){
  for(const [i,raw] of pages[c].entries()){
   if(printedIndexes[c].includes(i+1))continue
   if(c==="g"&&i>=7&&i<98)continue
   const lines=raw.split('\n').filter(x=>x.trim()!==String(i+1)&&!/^\s*Town of Provincetown(?: General By-Laws| Harbor Regulations|, Massachusetts – Zoning By-laws)\s*(?:Page )?\d*$/i.test(x))
   if(lines.filter(x=>/\S {5,}\S/.test(x)).length<5)continue
   const key=titleAt(c,i+1)
   tableText.set(key,(tableText.get(key)||'')+lines.join('\n').trimEnd()+'\n')
  }
 }
 for(const b of stream){
  const topic=titleAt(c,b.n)
  if(topic!==current){
   current=topic
   html+=`<h2 class="streamtitle" ${b.kind==='chapter'?'data-repeated':''} data-start="${b.id}">${topic}</h2>`
   if(tableText.has(topic))html+=`<details class="alignment"><summary>View aligned columns</summary><pre class="wb-code" data-columns tabindex="0">${escapeHTML(tableText.get(topic))}</pre></details>`
  }
  if(b.c==='p'&&b.num==='4-10-3')html+='<p><a class="wb-link" href="#review">Review example →</a></p>'
  if(isBaseStream&&c==='h'&&b.n===55){
   html+='<div id="block-'+b.id+'" class="block wb-passage">MacMillan Pier map</div>'
  }else html+=blockHTML(b,b===start?q:'')
  if(isBaseStream){
   const image=figures[c+b.n]
   if(image&&pageBlocks[c+b.n].at(-1)===b){
    const map=c==='h'&&b.n===55||c==='z'&&b.n===129
    html+=`<details ${map?'open':''}><summary>${map?'Map':'Source illustration'}</summary><img width="1224" height="1584" loading="lazy" src="${image}" alt="${topic}"></details>`
   }
  }
 }
 const edStatusLabel=edInfo?.status==='adopted_pending_effective'?('Adopted · effective '+(edInfo.effectiveDate||edDate)):(edInfo?.status==='superseded'?'Superseded archive':'Effective')
 const displayDate=edDate===edition[c]?baseDate:edDate
 const draftNote=(typeof isSignedIn==='function'&&isSignedIn()&&syncState.document&&syncState.collection===c)
  ?` · Proposed draft: ${escapeHTML(syncState.document.title)} (Rev ${syncState.document.currentRevisionNumber})`:''
 const banners=editionBannersHTML(c,edDate,edInfo,start,redirectedFrom)
 shell(c,start.n,`<article class="wb-text" data-long><div class="wb-stack"><p class="streammeta wb-small wb-muted">${escapeHTML(displayDate)} edition · ${escapeHTML(edStatusLabel)} · Unreviewed extraction${draftNote} ${dirty(c)&&canUseStructure()?'<a class="wb-link" href="#structure/'+token(start)+'">Proposed draft preview</a>':''}</p>${banners}</div><div id="law">${html}</div></article>`,null,start)
 const law=$('#law')
 if(isBaseStream||(edInfo?.status==='effective'&&edDate===activeEditionDate(c)))decorateGroups(law,stream)
 const nodes=Array.from(law.querySelectorAll('.block'))
 const el=document.getElementById('block-'+start.id)
 if(target&&el)el.classList.add('focused')
 const bar=$('.crumbs')
 const path=document.createElement('div')
 path.className='reader-path'
 path.append(...bar.childNodes)
 bar.append(path)
 mountReferences(c,law,edDate)
 bar.insertAdjacentHTML('beforeend',`<a class="returnlink wb-link" href="${q?dest:url}" ${q?'':'target="_blank"'}>${q?'← Results':'Source PDF @arrow-up-right@'}</a>`)
 const actions=document.createElement('div')
 actions.className='reader-actions wb-toolbar'
 actions.append($('.drawer'),$('.refbutton'))
 actions.insertAdjacentHTML('beforeend','<button class="wb-button" id="copy" aria-label="Copy citation" title="Copy citation">@copy@<span class="wb-word" aria-live="polite">Copy citation</span></button>')
 bar.append(actions)
 const header=document.querySelector('header')
 const top=()=>header.offsetHeight+bar.offsetHeight+18
 updateNavigation(c,start)
 const spot=!target&&law.querySelector('[data-start="'+start.id+'"]')||el
 function jump(){
  // Review hides the header. Restore its sticky offset before the first paint.
  document.documentElement.style.setProperty('--wb-top',header.offsetHeight+'px')
  if(start===stream[0])scrollTo(0,0)
  else if(spot)scrollBy(0,spot.getBoundingClientRect().top-top())
  updateNavigation(c,start)
 }
 if(restore){
  scrollTo(0,restore.y)
  updateNavigation(c,resolveEditionBlock(c,edDate,restore.block?.split('/').slice(1).join('/'))?.block||blocks.get(restore.block)||start)
  restore=null
 }else{
  jump()
  // The kit moves account actions after routing. Measure the final header
  // before scroll tracking derives the active citation from the viewport.
  queueMicrotask(()=>{if(law.isConnected)jump()})
 }
 let readingWidth=law.clientWidth
 syncReader=()=>{
  if(!law.isConnected){syncReader=null;return}
  // Reflow can move a passage thousands of pixels in a continuous edition.
  if(law.clientWidth!==readingWidth){
   readingWidth=law.clientWidth
   const anchor=law.querySelector('[data-reading]')
   if(anchor&&scrollY>0)scrollBy(0,anchor.getBoundingClientRect().top-top())
  }
  let lo=0,hi=nodes.length
  const y=top()+22
  while(lo<hi){
   const mid=(lo+hi)>>1
   if(nodes[mid].getBoundingClientRect().top<=y)lo=mid+1
   else hi=mid
  }
  let i=Math.max(0,lo-1)
  const next=nodes[lo]?.previousElementSibling
  if(next?.matches('h2,.alignment')&&next.getBoundingClientRect().top<=y+25)i=lo
  if(stream[i]&&stream[i]!==activeBlock)updateNavigation(c,stream[i])
 }
 scheduleSync()
 const copyLabel=$('#copy span')
 let resetCopy
 $('#copy').onclick=async()=>{
  const b=activeBlock||start,num=b.owner||b.num
  const cited=groupFor.get(b)?.parent||b
  const citation='Town of Provincetown, '+name+', '+(num?'§ '+num:titleAt(c,b.n))+' ('+displayDate+'). '+shareURL(address(cited).slice(1))
  try{
   await navigator.clipboard.writeText(citation)
   copyLabel.textContent='Citation copied'
   copyLabel.classList.add('wb-feedback')
   clearTimeout(resetCopy)
   resetCopy=setTimeout(()=>{copyLabel.textContent='Copy citation';copyLabel.classList.remove('wb-feedback')},1800)
  }catch{prompt('Copy citation',citation)}
 }
 if(typeof loadPublicHistory==='function'&&typeof isStaticEnvironment==='function'&&!isStaticEnvironment()){
  loadPublicHistory().then(changed=>{
   if(!changed||!law.isConnected)return
   const pane=$('#incoming')
   if(pane&&!pane.hidden){
    const cur=pane.dataset.block?resolveEditionBlock(c,pane.dataset.edition||edDate,pane.dataset.block.split('/').slice(1).join('/'))?.block||blocks.get(pane.dataset.block):null
    if(cur)showTimeline(c,pane,cur)
   }
  }).catch(()=>{})
 }
}
// A selection can be revisited after manually scrolling away from it.
document.addEventListener('click',e=>{
 const a=e.target.closest('.tree a,.crumbs a')
 if(a&&a.hash===location.hash&&!e.ctrlKey&&!e.metaKey){e.preventDefault();render()}
})

// Index the same resolved citations used by inline previews, once per citing block.
const incoming=new Map()
for(const {b} of rows){
 for(const {target,m} of references(b)){
  const key=token(target)
  if(!incoming.has(key))incoming.set(key,new Map())
  const sources=incoming.get(key)
  if(!sources.has(b))sources.set(b,m.index)
 }
}
function sourceLink(b,i,num){
 const start=Math.max(0,i-55),end=i+num.length+66
 const left=b.text.slice(start,i).replace(start?/^\S*\s+/:/^$/,'')
 const right=b.text.slice(i+num.length,end).replace(end<b.text.length?/\s+\S*$/:/^$/,'')
 return `<a href="${address(b)}" class="incoming-link wb-result">
 <small>${collections[b.c][1]}</small>
 <h3>${b.owner?'§ '+b.owner:escapeHTML(titleAt(b.c,b.n))}</h3>@arrow-right@
 <p>${start?'…':''}${escapeHTML(left)}<mark>${num}</mark>${escapeHTML(right)}${end<b.text.length?'…':''}</p></a>`
}
function mountReferences(c,law,edDate){
 const workspace=$('.workspace')
 workspace.insertAdjacentHTML('beforeend',`<aside id="incoming" class="wb-rail" data-side aria-label="Referenced by"><div class="refheader wb-rail-head"><h2>Referenced by</h2><b class="refcount wb-muted"></b><button class="refclose wb-button wb-drawer" data-size="compact" data-for="side">Close</button></div><p class="refsubject"></p><div class="reflist wb-results wb-scroll"></div><footer class="refnote">Based on matching citations in all four collections. Some references may be missing.</footer></aside>`)
 $('.crumbs').insertAdjacentHTML('beforeend','<button class="refbutton wb-button wb-drawer" data-for="side" aria-controls="incoming" aria-expanded="false">References & history</button>')
 const pane=$('#incoming'),toggle=$('.refbutton'),close=$('.refclose')
 pane.dataset.edition=edDate||edition[c]
 panelTabs(c,pane)
 function open(state){
  pane.toggleAttribute('data-open',state)
  toggle.setAttribute('aria-expanded',state)
  if(state){
   $('.tree').removeAttribute('data-open')
   $('.drawer').setAttribute('aria-expanded','false')
   close.focus()
  }else toggle.focus()
 }
 toggle.onclick=()=>open(!pane.hasAttribute('data-open'))
 close.onclick=()=>open(false)
 workspace.addEventListener('keydown',e=>{if(e.key==='Escape'&&pane.hasAttribute('data-open'))open(false)})
 $('.drawer').addEventListener('click',()=>{if(pane.hasAttribute('data-open')){open(false);$('.tree-close').focus()}})
 pane.addEventListener('click',e=>{
  const a=e.target.closest('.incoming-link')
  if(!a||e.ctrlKey||e.metaKey||e.shiftKey||e.altKey)return
  const rawId=pane.dataset.block?.split('/').slice(1).join('/')
  const b=resolveEditionBlock(c,pane.dataset.edition||edition[c],rawId)?.block||blocks.get(pane.dataset.block)
  if(!b)return
  const num=b.owner||b.num
  trail.push({label:collections[c][1]+' '+(num?'§ '+num:titleAt(c,b.n)),hash:address(b),y:scrollY,block:token(b)})
  if(a.hash===location.hash){e.preventDefault();render()}
 })
 law.addEventListener('click',e=>{
  const node=e.target.closest('.block')
  if(!node||e.target.closest('a,button')||!getSelection().isCollapsed)return
  const b=resolveEditionBlock(c,pane.dataset.edition||edition[c],node.id.slice(6))?.block||blocks.get(c+'/'+node.id.slice(6))
  if(b)updateNavigation(c,b)
 })
}
function showReferences(b){
 const pane=$('#incoming')
 if(!pane)return
 const num=b.owner||b.num,key=b.c+'/'+(num||b.id)
 pane.dataset.block=token(b)
 pane.dataset.edition=b.editionDate||edition[b.c]
 const node=document.getElementById('block-'+b.id)
 const old=$('#law [data-reading]')
 if(old!==node){old?.removeAttribute('data-reading');node?.setAttribute('data-reading','')}
 if(pane.dataset.key===key)return
 pane.dataset.key=key
 showTimeline(b.c,pane,b)
 const entries=incoming.get(key)||new Map(),count=entries.size
 $('.refcount').textContent=count
 $('.refbutton').textContent='References ('+count+')'
 $('.refbutton').setAttribute('aria-label','References ('+count+'), history and proofs')
 $('.refsubject').textContent=num?collections[b.c][1]+' · § '+num:'No numbered provision selected'
 const list=$('.reflist')
 list.innerHTML=count?[...entries].map(([source,i])=>sourceLink(source,i,num)).join(''):
 `<div class="refempty wb-rows"><p>${num?'No matching citations found for this section.':'Select a numbered provision in the text to see its references.'}</p><p><a class="wb-link" href="${address(sections.get('z/5300'))}">Explore Zoning § 5300 →</a></p></div>`
 list.scrollTop=0
}
