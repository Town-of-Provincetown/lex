function draftDelta(c){
 return delta(shared[c].active,snapshot(groupStore.get(c)))
}
function dirty(c){
 const {remove,add}=draftDelta(c)
 return !!(remove.length||add.length)
}
function batchControls(c,refresh){
 const j=journals[c],data=shared[c],changed=dirty(c),signedIn=typeof isSignedIn==='function'&&isSignedIn()
 const redo=j.redo.at(-1)
 $('#batch').innerHTML=`<div class="row between"><b>${changed?'Private draft':'Published structure'}</b>
 ${redo?'<button class="link" id="redo">Redo</button>':''}</div>
 ${j.stale?'<p role="alert">Publication changed. Your earlier draft is separate.</p><button class="btn" id="reconcile">Compare earlier draft</button>':''}
 ${changed?'<button class="btn primary" id="reviewDraft">Review for publication</button>':''}
 ${!signedIn&&j.log.length?'<button class="link" id="saveDraft">Save draft</button>':''}
 <small>Editorial history · ${data.history.length} published · <a class="link" href="${project}/actions/workflows/editorial.yml" target="_blank" rel="noopener">Deployment status ↗</a></small>
 ${historyCards(c,data.history)}`
 if(redo)$('#redo').onclick=()=>{
  if(record(c,{time:Date.now(),redo:redo.id}))refresh()
  else alert('History changed. Reload before editing.')
 }
 if($('#saveDraft'))$('#saveDraft').onclick=e=>{
  try{
   if(localStorage.getItem(j.key)!==(j.saved??null))throw Error()
   const saved=JSON.stringify(j.log.map(row=>row.event))
   localStorage.setItem(j.key,saved)
   j.saved=saved;j.temporary=false
   e.target.textContent='Draft saved locally'
  }catch{e.target.textContent='Unable to save. Check storage or reload.'}
 }
 if(changed)$('#reviewDraft').onclick=()=>reviewBatch(c,draftDelta(c))
 if(j.stale)$('#reconcile').onclick=()=>reviewBatch(c,j.stale)
 bindRestores($('#batch'),c)
}
function comparison(c,{remove,add},detail=false){
 const ids=new Set([...remove,...add].flatMap(r=>r.children))
 const byOwner=new Map()
 for(const b of streams[c]){
  if(!ids.has(b.id))continue
  const key=b.owner?'§ '+b.owner:titleAt(c,b.n)
  if(!byOwner.has(key))byOwner.set(key,[])
  byOwner.get(key).push(b)
 }
 function state(rows,b){
  const row=rows.find(r=>r.children.includes(b.id))
  return row?types.get(row.type)+(row.parent?' · § '+row.parent:''):'Source block'
 }
 return [...byOwner].map(([label,items])=>`<section><b>${escapeHTML(label)}</b>${items.map(b=>
  `<div class="diff"><small>${b.id} · ${state(remove,b)} → ${state(add,b)}</small>${detail?'<p>'+escapeHTML(b.text)+'</p>':''}</div>`).join('')}</section>`).join('')
}
function reviewBatch(c,patch,restore=null){
 const data=shared[c],dialog=document.createElement('dialog')
 const {remove,add}=patch
 let conflict=''
 try{applyDelta(c,data.active,patch)}catch{conflict='The current structure conflicts with this change. Re-select the affected blocks against the latest version.'}
 dialog.className='groupdialog publication'
 dialog.setAttribute('aria-label','Review editorial revision')
 dialog.innerHTML=`<div class="dialogtop row between"><h2>${restore?'Review reversal':'Review editorial revision'}</h2><button class="btn">Close</button></div>
 <div class="excerpt stack"><b>${collections[c][1]} · ${edition[c]} · Base ${data.head?.slice(0,8)||'original'}</b>
 ${comparison(c,patch,true)}
 ${conflict?`<p role="alert">${conflict}</p>`:`<small>Printed labels, wording, order and ownership stay fixed. Recheck affected models before relying on them.</small>
 <label>Public editorial note<textarea id="reason" maxlength="500" rows="3" placeholder="Explain the change and its scope"></textarea></label>
 <button id="prepare" class="btn primary">Prepare reviewed batch</button>
 <div class="handoff" hidden><p>Copy this batch and open GitHub. Choose <b>Run workflow</b> on <b>main</b>, paste the batch and confirm approval. Only repository writers can publish.</p>
 <textarea readonly aria-label="Reviewed batch"></textarea>
 <div class="row between"><button class="btn" id="copyBatch">Copy batch</button><a class="btn primary" href="${project}/actions/workflows/editorial.yml" target="_blank" rel="noopener">Open GitHub ↗</a></div>
 <small>Prepared only. A commit records approval. Publication is confirmed when the deployment succeeds. Reload to see the shared revision.</small></div>`}
 </div>`
 document.body.append(dialog)
 dialog.onclose=()=>dialog.remove()
 dialog.querySelector('button').onclick=()=>dialog.close()
 if(!conflict){
  const note=$('#reason'),handoff=$('.handoff'),output=handoff.querySelector('textarea')
  note.oninput=()=>handoff.hidden=true
  $('#prepare').onclick=()=>{
   try{
    const batch={collection:c,base:data.head,edition:edition[c],checksum:sourceHashes[c],fingerprint:data.fingerprint,note:note.value.trim(),remove,add,restore}
    checkSubmission(batch)
    output.value=JSON.stringify(batch)
    requireEdit(output.value.length<=60000,'Split this batch into smaller changes.')
    handoff.hidden=false
    output.focus();output.select()
   }catch(e){alert(e.message);note.focus()}
  }
  $('#copyBatch').onclick=async e=>{
   output.select()
   try{await navigator.clipboard.writeText(output.value);e.target.textContent='Copied'}
   catch{e.target.textContent='Copy selected text'}
  }
 }
 dialog.showModal()
}
function historyCards(c,events){
 return events.slice().reverse().map(event=>`<details class="revision">
 <summary>${escapeHTML(event.actor)} · ${new Date(event.time).toLocaleDateString()} · ${event.revision.slice(0,8)}</summary>
 <p>${escapeHTML(event.note)}</p>
 ${event.restore?'<small>Reverses '+event.restore.slice(0,8)+'</small>':''}
 <small>Approved · ${new Date(event.time).toLocaleString()} · ${event.base?.slice(0,8)||'Original'} → ${event.revision.slice(0,8)}</small>
 ${comparison(c,event)}
 <div class="row between"><a class="link" href="${project}/commit/${event.commit}" target="_blank" rel="noopener">Commit ${event.commit.slice(0,7)} ↗</a>
 <button class="link" data-restore="${event.revision}">Restore previous</button></div></details>`).join('')
}
function bindRestores(container,c){
 for(const button of container.querySelectorAll('[data-restore]'))button.onclick=()=>{
  const event=shared[c].history.find(e=>e.revision===button.dataset.restore)
  reviewBatch(c,{remove:event.add,add:event.remove},event.revision)
 }
}
function panelTabs(c,pane){
 const tabs=document.createElement('div')
 tabs.className='paneltabs'
 tabs.innerHTML=['References','History','Proofs'].map((name,i)=>`<button class="link" aria-pressed="${!i}">${name}</button>`).join('')
 pane.prepend(tabs)
 pane.insertAdjacentHTML('beforeend','<div class="timeline" hidden></div>')
 for(const button of tabs.children)button.onclick=()=>{
  for(const tab of tabs.children)tab.setAttribute('aria-pressed',tab===button)
  pane.dataset.tab=button.textContent
  showTimeline(c,pane,blocks.get(pane.dataset.block))
 }
}
function showTimeline(c,pane,b){
 const tab=pane.dataset.tab||'References',box=pane.querySelector('.timeline')
 const references=tab==='References'
 for(const el of pane.querySelectorAll('.refheader .tag,.reflist,.refnote'))el.hidden=!references
 pane.querySelector('.refheader h2').textContent=references?'Referenced by':tab
 box.hidden=references
 if(references||!b)return
 const affected=shared[c].history.filter(event=>[...event.add,...event.remove].some(r=>r.children.some(id=>{
  const item=blocks.get(c+'/'+id)
  return item===b||b.owner&&item.owner===b.owner
 })))
 if(tab==='Proofs'){
  box.innerHTML=`<b>Verification history</b><p>No verified models are linked to this passage.</p>
  ${affected.length?'<p>Review model assumptions against the changed structure before relying on results.</p>':''}`
 }else{
  box.innerHTML=`<b>Legislative history</b><p><a class="link" href="${href(c,1)}">View the source edition’s history →</a></p>
   <b>Published editorial history</b>${historyCards(c,affected)||'<p>No published changes for this passage.</p>'}`
  bindRestores(box,c)
 }
}
