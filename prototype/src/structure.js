const editURL=b=>'#structure/'+token(b)
const example=sections.get('g/4-2-1')
const editorTab=$('nav a[href="#structure"]')
editorTab.addEventListener('click',e=>{
 if(!$('#law')||!activeBlock||e.ctrlKey||e.metaKey||e.shiftKey)return
 e.preventDefault()
 location.hash=editURL(activeBlock)
})
function structure(){
 syncReader=null
 if(modal.open)modal.close()
 input.value=''
 const [,key,id]=location.hash.split('/')
 const c=codes.includes(key)?key:'g',stream=streams[c]
 let anchor=blocks.get(c+'/'+id)||(!key?example:stream[0])
 anchor=aliases.get(token(anchor))||anchor
 if(!positions.has(anchor))anchor=stream[0]
 const selected=new Set()
 let last=null,format='group',current=null
 const label=b=>b.owner?'§ '+b.owner:titleAt(b.c,b.n)
 const atTopic=p=>stream.find(b=>b.n>=p)||stream.at(-1)
 const text=b=>c==='h'&&b.n===55?'MacMillan Pier map':b.text
 const selectedItems=()=>[...selected].sort((a,b)=>positions.get(a)-positions.get(b))
 const groups=groupStore.get(c),journal=journals[c]
 const option=(value,label,active)=>`<option value="${value}" ${active?'selected':''}>${escapeHTML(label)}</option>`
 let previousTopic=''
 view.innerHTML=`<div class="editwrap">
  <div class="row between wb-heading"><div><h1>Structure editor</h1>
   <p class="editor-intro">Organize passages in a private draft. The wording and citations stay intact.</p></div>
   <span class="tag wb-status">Source text locked</span></div>
  <div class="tools wb-toolbar">
   <label class="wb-field">Collection<select id="collection">${codes.map(k=>option(k,collections[k][1],k===c)).join('')}</select></label>
   <label class="wb-field">Jump to topic<select id="topic">${topics[c].map(([p,name])=>option(p,name,titleAt(c,anchor.n)===name)).join('')}</select></label>
   <a href="#structure/g/4-2-1" id="example" class="link wb-button">Try § 4-2-1 →</a>
  </div>
  <div class="editgrid">
   <section class="panel sourcepane wb-card">
    <div class="row between selbar"><h2>Source blocks</h2>
     <span id="count" role="status"></span><button class="link wb-link" id="clear">Clear</button>
     <button class="selection-jump wb-link" type="button">Selection ↓</button></div>
    <div class="sourceblocks" role="group" aria-label="Source blocks">${stream.map((b,i)=>{
     const topic=titleAt(c,b.n)
     const heading=previousTopic===topic?'':`<h3>${topic}</h3>`
     previousTopic=topic
     return heading+`<label class="pick ${b.kind}" data-i="${i}"><input type="checkbox" value="${i}"><span>${escapeHTML(text(b))}</span></label>`
    }).join('')}</div>
   </section>
   <aside class="panel pad stack inspector wb-card" aria-label="Selection and draft"></aside>
  </div></div>`
 const pane=$('.sourceblocks'),inspector=$('.inspector'),labels=[...pane.querySelectorAll('.pick')]
 $('.selection-jump').onclick=()=>{
  inspector.scrollIntoView({block:'start'})
  $('#format').focus({preventScroll:true})
 }
 const row=b=>labels[positions.get(b)]
 const box=b=>row(b).querySelector('input')
 // The shared kit and fonts can finish loading after the first jump.
 // Keep the current anchor visible when wrapping changes on resize.
 const alignSource=()=>{pane.scrollTop=row(anchor).offsetTop}
 if(new URLSearchParams(location.search).get('embed')==='woodblock'){
  let width=pane.clientWidth
  const observer=new ResizeObserver(()=>{
   if(!pane.isConnected){observer.disconnect();return}
   if(width!==pane.clientWidth){width=pane.clientWidth;alignSource()}
  })
  observer.observe(pane)
  document.fonts.ready.then(()=>{if(pane.isConnected)alignSource()})
 }
 const jump=b=>{
  anchor=b
  alignSource()
  $('#topic').value=topics[c].filter(([p])=>p<=b.n).at(-1)[0]
  labels.forEach(el=>el.classList.remove('here'))
  row(b).classList.add('here')
 }
 function reflect(){
  for(const b of stream){
   const g=groupFor.get(b)
   const el=row(b)
   el.classList.toggle('saved',!!g)
   box(b).disabled=!!g
   if(g&&g.items[0]===b)el.dataset.group=types.get(g.type)
   else delete el.dataset.group
  }
 }
 function choose(b,on){
  if(on&&groupFor.has(b))return
  if(on)selected.add(b);else selected.delete(b)
  box(b).checked=on
 }
 function clear(){
  for(const b of selected)choose(b,false)
  last=null;current=null
 }
 function showSaved(g){
  clear();current=g;jump(g.items[0]);inspect()
 }
 function undo(change){
  if(!record(c,{time:Date.now(),undo:change.id}))return alert('History changed. Reload before editing.')
  clear();reflect()
  if(change.before)showSaved(change.before)
  else inspect()
 }
 function inspect(){
  const latest=[...groups].filter(g=>g.id>=0).sort((a,b)=>b.id-a.id)[0]
  const formats=[...types].map(([key,name])=>option(key,name,key===(current?.type||format))).join('')
  const items=selectedItems()
  const first=items[0]||anchor
  const error=journal.invalid?'Saved history could not be verified. Editing disabled.':groupError(items,format)
  $('#count').textContent=items.length?items.length+' selected':current?current.items.length+' grouped':'None selected'
  $('#clear').disabled=!items.length&&!current
  const shortcuts=c==='g'&&!groupFor.has(example)&&!groupFor.has(streams.g[positions.get(example)+1])
  inspector.innerHTML=`<div class="row between selection-title"><h2>${current?'Saved group':'Selection'}</h2><a class="link" id="inlibrary" href="${address(first)}">Library →</a></div>
   <div class="muted selection-meta">${escapeHTML(label(first))} · ${collections[c][2]}</div>
   <div id="sync-status" class="stack" role="status" aria-live="polite" ${typeof isSignedIn==='function'&&isSignedIn()?'':'hidden'}></div>
   ${typeof isSignedIn==='function'&&isSignedIn()?`<div class="server-draft-bar stack">
    <div class="row between"><b style="font-size:13px">${escapeHTML(syncState.document?syncState.document.title:(syncState.title||collections[c][1]+' draft'))}</b>
    <span class="tag">${escapeHTML(syncState.scopeType==='workspace'?(authState.workspaces.find(w=>w.id===syncState.workspaceId)?.name||'Workspace'):'Personal')}</span></div>
    <div class="row between"><button type="button" class="link" id="new-server-draft">New blank draft</button><a class="link" href="#drafts">All drafts →</a></div>
   </div>`:''}
   ${current?`<div class="checks" role="status">${types.get(current.type)} · ${current.items.length} blocks</div>
   <a class="btn primary wb-button" data-kind="primary" href="${address(current.parent||first)}">Read grouped text →</a>
   <label class="wb-field">Change structural type<select id="format">${formats}</select></label>
   <p role="status" class="validation">Choose another type to preview a change.</p>
   <button class="btn primary wb-button" data-kind="primary" id="group" disabled>Preview change</button>
   <button class="btn wb-button" id="undo">${current.id<0?'Remove from draft':current.before?'Undo type change':'Undo grouping'}</button><button class="link" id="new">Start another group</button>`:
   `<p class="hint">Choose adjacent blocks to group them, or one block to set its type. <span class="range-hint">Shift-click to select a range.</span></p>
   ${shortcuts&&!items.length&&first.owner==='4-2-1'?'<button class="btn wb-button" id="all">Select all 8 motions</button>':''}
   <label class="wb-field">Display as<select id="format">${formats}</select></label>
   <p class="muted">${isList(format)?'Keep printed labels and cite the parent provision.':'Keep each section and citation intact.'}</p>
   <p role="status" class="validation" ${!items.length&&!journal.invalid?'hidden':''}>${error||'✓ Adjacent blocks in source order'}</p>
   ${items.length>1&&error.startsWith('Fill')?'<button class="btn wb-button" id="fill">Select everything between</button>':''}
   <button class="btn primary wb-button" data-kind="primary" id="group" ${error?'disabled':''}>Preview grouping</button>`}
   <label class="wb-field saved-groups">Saved groups · ${groups.size}<select id="saved" ${groups.size?'':'disabled'}><option value="">Choose a group</option>${[...groups].map((g,i)=>option(i,label(g.items[0])+' · '+text(g.items[0]).slice(0,46),g===current)).join('')}</select></label>
   <div id="batch"></div><h2 class="history-title">Private draft history</h2>
   <small>${collections[c][1]} · ${edition[c]} · Separate from legislative history</small>
   ${latest&&latest!==current?'<button id="lastEdit" class="btn wb-button">Undo last edit</button>':''}
   <div class="events">${journal.log.slice().reverse().map(({event,change},i)=>{
    const before=types.get(change.before?.type)||'Source blocks',after=types.get(change.type)
    return `<button class="event" data-id="${journal.log.length-1-i}"><b>${event.undo!==undefined?'Undo · '+after+' → '+before:(event.legacy?'Imported · ':'')+before+' → '+after}</b>
    <small>${label(change.items[0])} · ${change.items[0].id} – ${change.items.at(-1).id}</small>
    <small>${new Date(event.time).toLocaleString()}</small></button>`
   }).join('')||'<small>No private edits for this edition.</small>'}</div>
   <small>${typeof isSignedIn==='function'&&isSignedIn()?'Private server draft · separate from public edition.':(journal.temporary?'Storage unavailable. Changes last until reload.':'Draft saved in this browser.')} Publishing requires workspace review and approval.</small>
   ${typeof isSignedIn==='function'&&isSignedIn()&&syncState.document?`<div class="stack server-revs"><b>Server revision history</b>
    ${(syncState.revisions||[]).map(rev=>`<div class="diff">
     <div class="row between"><b>Rev ${rev.revisionNumber} · ${escapeHTML(rev.operation)}</b>
     ${rev.revisionNumber!==syncState.document.currentRevisionNumber?`<button type="button" class="link srv-restore" data-rev-id="${escapeHTML(rev.id)}">Restore snapshot</button>`:'<span class="tag green">Current</span>'}</div>
     <small class="muted">${escapeHTML(rev.actorLabel)} · ${new Date(rev.createdAt).toLocaleString()}</small>
     ${rev.note?`<small>${escapeHTML(rev.note)}</small>`:''}
    </div>`).join('')||'<small class="muted">No server revisions yet.</small>'}
   </div>`:''}
   <div class="row between"><a class="link" href="#export-drafts" id="export-local-btn">Export local drafts</a>${typeof isSignedIn==='function'&&isSignedIn()?'<a class="link" href="#import">Import →</a>':''}</div>`
  if(typeof renderSyncStatus==='function')renderSyncStatus()
  if($('#new-server-draft'))$('#new-server-draft').onclick=()=>{
   if(typeof confirmDiscardPending==='function'&&!confirmDiscardPending('start a new draft'))return
   syncState.forceNewDraft={collection:c,scopeType:'personal',workspaceId:null,title:collections[c][1]+' draft'}
   enterUnsavedDraftBuffer(c,syncState.forceNewDraft)
   syncState.forceNewDraft=null
   clear();reflect();inspect()
  }
  inspector.querySelectorAll('.srv-restore').forEach(btn=>{
   btn.onclick=()=>restoreServerRevision(btn.dataset.revId)
  })
  batchControls(c,()=>{clear();reflect();inspect()})
  if($('#lastEdit'))$('#lastEdit').onclick=()=>undo(latest)
  for(const button of inspector.querySelectorAll('.event'))button.onclick=()=>{
   const b=journal.log[button.dataset.id].change.items[0]
   if(groupFor.has(b))showSaved(groupFor.get(b))
   else{clear();jump(b);inspect()}
  }
  $('#saved').onchange=e=>{if(e.target.value!=='')showSaved([...groups][+e.target.value])}
  if(current){
   $('#undo').onclick=()=>undo(current)
   $('#format').onchange=e=>{
    const error=groupError(current.items,e.target.value,current)
    $('.validation').textContent=error||'✓ Adjacent blocks in source order'
    $('#group').disabled=!!error
   }
   $('#group').onclick=()=>{format=$('#format').value;preview(current.items)}
   $('#new').onclick=()=>{clear();inspect()}
   return
  }
  $('#format').onchange=e=>{format=e.target.value;inspect();$('#format').focus()}
  if($('#all'))$('#all').onclick=()=>{
   const motions=stream.slice(positions.get(example)+1,positions.get(example)+9)
   if(motions.every((b,i)=>b.owner==='4-2-1'&&b.text.startsWith((i+1)+'. '))){
    motions.forEach(b=>choose(b,true));format='ol';jump(example);inspect()
   }
  }
  if($('#fill'))$('#fill').onclick=()=>{
   stream.slice(positions.get(first),positions.get(items.at(-1))+1).forEach(b=>choose(b,true))
   inspect()
  }
  $('#group').onclick=()=>preview(items)
 }
 function preview(items){
  if(groupError(items,format,current))return
  const list=isList(format),tag=format==='group'?'div':format,child=list?'li':'span'
  const dialog=document.createElement('dialog')
  dialog.className='groupdialog wb-dialog'
  dialog.setAttribute('aria-label','Preview grouping')
  dialog.innerHTML=`<div class="dialogtop"><small>${collections[c][1]} · ${items.length} blocks</small><h2>${types.get(format)+(list?' · § '+listParent(items).num:'')}</h2></div>
   <div class="excerpt"><${tag} class="${list?'motions':format==='group'?'visualgroup':'editorial'}">${items.map(b=>`<${child} data-item>${escapeHTML(text(b))}</${child}>`).join('')}</${tag}></div>
   <div class="dialogend stack"><div class="checks wb-notice" role="status">✓ Exact text and order verified</div><div class="row between"><button class="btn wb-button" id="back">Back</button><button class="btn primary wb-button" data-kind="primary" id="apply">Apply to draft</button></div></div>`
  document.body.append(dialog)
  dialog.onclose=()=>dialog.remove()
  dialog.showModal()
  function verify(){
   const nodes=[...dialog.querySelector('.excerpt').firstElementChild.children]
   const valid=!groupError(items,format,current)&&nodes.length===items.length&&nodes.every((el,i)=>el.textContent===text(items[i]))
   if(!valid){dialog.querySelector('.checks').dataset.kind='stop';dialog.querySelector('.checks').textContent='Verification failed. Review the selection.';$('#apply').disabled=true}
   return valid
  }
  verify()
  $('#back').onclick=()=>dialog.close()
  $('#apply').onclick=()=>{
   if(!verify())return
   const g=applyType(items,format,current)
   if(!g){dialog.querySelector('.checks').dataset.kind='stop';dialog.querySelector('.checks').textContent='History changed. Reload before editing.';return}
   dialog.close();reflect();showSaved(g)
   $('#undo').focus({preventScroll:true})
  }
 }
 pane.addEventListener('click',e=>{
  const label=e.target.closest('.pick')
  if(!label)return
  const b=stream[+label.dataset.i]
  if(groupFor.has(b)){e.preventDefault();showSaved(groupFor.get(b));return}
  if(e.target.tagName!=='INPUT')return
  current=null
  const i=positions.get(b)
  if(e.shiftKey&&last!==null){
   stream.slice(Math.min(i,last),Math.max(i,last)+1).forEach(x=>choose(x,true))
  }else choose(b,e.target.checked)
  last=i;anchor=b
  if(selected.size===1)format=listParent([b])&&/^\d+[.)] /.test(b.text)?'ol':'group'
  if(isList(format)&&!listParent(selectedItems()))format='group'
  inspect()
 })
 $('#clear').onclick=()=>{clear();inspect()}
 $('#collection').onchange=e=>{
  if(typeof confirmDiscardPending==='function'&&!confirmDiscardPending('switch collections')){e.target.value=c;return}
  location.hash=editURL(streams[e.target.value][0])
 }
 $('#topic').onchange=e=>{jump(atTopic(+e.target.value));if(!selected.size){current=null;inspect()}}
 $('#example').onclick=e=>{
  if(c!=='g')return
  e.preventDefault();clear();jump(example)
  const g=groupFor.get(stream[positions.get(example)+1])
  if(g)showSaved(g);else inspect()
 }
 if(typeof syncState!=='undefined'){
  syncState.structureRefresh=full=>{
   if(!$('.editwrap'))return
   if(full)structure()
   else{reflect();inspect()}
  }
 }
 reflect()
 const saved=groupFor.get(anchor)||(anchor===example&&groupFor.get(stream[positions.get(example)+1]))
 if(saved)showSaved(saved);else{jump(anchor);inspect()}
 if(typeof isSignedIn==='function'&&isSignedIn()&&(!syncState.document||syncState.collection!==c)){
  autoResumeDraftForCollection(c).then(()=>{
   if(!$('.editwrap'))return
   clear();reflect()
   const nextSaved=groupFor.get(anchor)||(anchor===example&&groupFor.get(stream[positions.get(example)+1]))
   if(nextSaved)showSaved(nextSaved);else inspect()
  })
 }
}
