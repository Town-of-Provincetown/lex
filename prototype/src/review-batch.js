let lastValidatedBatch=null
let publicHistoryState={loaded:false,fetchedAt:0,editorialHistory:[],legislativeHistory:[],editions:[],verificationFlags:[],pendingPromise:null}

function canMemberCapability(ws,cap,c=null){
 if(!ws)return false
 const colCaps=c&&ws.capabilities?.collections?.[c]
 if(colCaps&&Object.prototype.hasOwnProperty.call(colCaps,cap))return Boolean(colCaps[cap])
 if(ws.capabilities&&Object.prototype.hasOwnProperty.call(ws.capabilities,cap))return Boolean(ws.capabilities[cap])
 return Boolean(ws.effectiveCapabilities?.[cap])
}

function revisionRefLabel(c,sha,events=null){
 if(!sha)return 'Source edition'
 const list=events||shared[c]?.history||[]
 const idx=list.findIndex(e=>e.revision===sha)
 const num=idx>=0?idx+1:null
 return num?`Rev ${c}-${num} · ${sha.slice(0,8)}`:sha.slice(0,8)
}

function nextRevisionLabel(c){
 const count=(shared[c]?.history?.length||0)+1
 return `Rev ${c}-${count}`
}

async function loadPublicHistory(force=false){
 if(typeof isStaticEnvironment==='function'&&isStaticEnvironment()){
  publicHistoryState.loaded=true
  return false
 }
 const now=Date.now()
 if(!force&&publicHistoryState.loaded&&now-publicHistoryState.fetchedAt<15000)return false
 if(publicHistoryState.pendingPromise)return publicHistoryState.pendingPromise
 publicHistoryState.pendingPromise=(async()=>{
  try{
   const res=await fetch('/api/public/history',{headers:{'Accept':'application/json'},credentials:'same-origin'})
   if(!res.ok)return false
   const data=await res.json()
   if(!data||typeof data!=='object')return false
   publicHistoryState.loaded=true
   publicHistoryState.fetchedAt=Date.now()
   publicHistoryState.editorialHistory=Array.isArray(data.editorialEvents)?data.editorialEvents:(Array.isArray(data.editorialHistory)?data.editorialHistory:[])
   publicHistoryState.legislativeHistory=Array.isArray(data.legislativeEnactments)?data.legislativeEnactments:(Array.isArray(data.legislativeHistory)?data.legislativeHistory:[])
   publicHistoryState.editions=Array.isArray(data.editions)?data.editions:[]
   publicHistoryState.verificationFlags=Array.isArray(data.verificationFlags)?data.verificationFlags:[]
   if(typeof publicHistoryCache!=='undefined'){
    publicHistoryCache=data
   }
   return true
  }catch{
   return false
  }finally{
   publicHistoryState.pendingPromise=null
  }
 })()
 return publicHistoryState.pendingPromise
}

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
 <small>Editorial history · ${data.history.length} published · ${signedIn?'<a class="link" href="#publish">Review &amp; publish queue →</a>':'Sign in to hosted Lex to submit'}</small>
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
// A signed-in dialog keeps its styles when it opens over a public page.
function staffHost(dialog){
 const host=document.createElement('div')
 host.dataset.staff=''
 host.append(dialog)
 document.body.append(host)
 return host
}
function reviewBatch(c,patch,restore=null){
 const data=shared[c],dialog=document.createElement('dialog')
 const {remove,add}=patch
 const signedIn=typeof isSignedIn==='function'&&isSignedIn()
 const staticEnv=typeof isStaticEnvironment==='function'&&isStaticEnvironment()
 let conflict=''
 try{applyDelta(c,data.active,patch)}catch{conflict='The current structure conflicts with this change. Re-select the affected blocks against the latest version.'}
 const teamWorkspaces=signedIn?(authState.workspaces||[]).filter(w=>w.kind==='team'&&canMemberCapability(w,'submit',c)):[]
 const activeWs=signedIn&&typeof activeWorkspaceObj==='function'?activeWorkspaceObj():null
 const defaultWsId=(!restore&&syncState.document?.scopeType==='workspace')?syncState.document.workspaceId:(teamWorkspaces.find(w=>w.id===activeWs?.id)?.id||teamWorkspaces[0]?.id||'')

 let actionHtml=''
 if(!conflict){
  if(signedIn){
   const wsSelectHtml=teamWorkspaces.length
    ?`<label>Target team workspace<select class="bm-select" id="sub-workspace">${teamWorkspaces.map(w=>`<option value="${escapeHTML(w.id)}" ${w.id===defaultWsId?'selected':''}>${escapeHTML(w.name)} (${escapeHTML(w.role)})</option>`).join('')}</select></label>`
    :`<div class="note" role="alert">Join or create a team workspace with <b>submit</b> rights for ${escapeHTML(collections[c][1])} to submit changes for review.</div>`
   actionHtml=`${wsSelectHtml}
    <label>Public editorial note<textarea id="reason" maxlength="500" rows="3" placeholder="Explain the change and its scope"></textarea></label>
    <div class="row between"><button type="button" id="submitReview" class="btn primary" ${teamWorkspaces.length?'':'disabled'}>${restore?'Propose reversal for review':'Submit for review'}</button><a class="link" href="#publish">Review &amp; publish queue →</a></div>
    <div id="review-validation" role="status" class="stack"></div>`
  }else{
   actionHtml=`<label>Public editorial note<textarea id="reason" maxlength="500" rows="3" placeholder="Explain the change and its scope"></textarea></label>
    <div class="row between"><button type="button" id="validateBatch" class="btn primary">Validate change locally</button>${staticEnv?'':'<a class="btn" href="#account">Sign in to submit →</a>'}</div>
    <div class="note" role="status"><b>${staticEnv?'Static offline mode':'Sign in required'}</b><p>${staticEnv?'Review submission, approval, and publication require signing in to hosted Lex. Local validation checks structure rules without modifying the public code.':'Sign in to hosted Lex to submit structural changes or reversals for workspace review and publication.'}</p></div>
    <div id="review-validation" role="status" class="stack"></div>`
  }
 }

 dialog.className='groupdialog publication'
 dialog.setAttribute('aria-label',restore?'Propose reversal':'Review editorial revision')
 dialog.innerHTML=`<div class="dialogtop row between"><h2>${restore?'Propose reversal':'Review editorial revision'}</h2><button type="button" class="btn">Close</button></div>
 <div class="excerpt stack"><b>${escapeHTML(collections[c][1])} · ${escapeHTML(edition[c])} · Base ${escapeHTML(revisionRefLabel(c,data.head))}</b>
 ${restore?`<small class="muted">Reversing ${escapeHTML(revisionRefLabel(c,restore))}</small>`:''}
 ${comparison(c,patch,true)}
 ${conflict?`<p role="alert">${escapeHTML(conflict)}</p>`:`<small>Printed labels, wording, order and ownership stay fixed. Recheck affected models before relying on them.</small>${actionHtml}`}
 </div>`
 const host=staffHost(dialog)
 dialog.onclose=()=>host.remove()
 dialog.querySelector('.dialogtop button').onclick=()=>dialog.close()

 if(!conflict){
  const note=$('#reason'),statusBox=$('#review-validation')
  const validateBtn=$('#validateBatch')
  if(validateBtn){
   validateBtn.onclick=()=>{
    try{
     const batch={collection:c,base:data.head,edition:edition[c],checksum:sourceHashes[c],fingerprint:data.fingerprint,note:note.value.trim(),remove,add,restore}
     checkSubmission(batch)
     lastValidatedBatch=batch
     statusBox.innerHTML=`<div class="checks">✓ Validated for Lex review · ${escapeHTML(collections[c][1])} · ${escapeHTML(nextRevisionLabel(c))} (${remove.length} removed, ${add.length} added)</div>`
    }catch(e){
     statusBox.innerHTML=`<p role="alert" style="color:var(--danger-ink)">${escapeHTML(e.message)}</p>`
     note.focus()
    }
   }
  }

  const submitBtn=$('#submitReview')
  if(submitBtn){
   submitBtn.onclick=async()=>{
    const proposedNote=note.value.trim()
    const wsId=$('#sub-workspace')?.value||''
    if(!proposedNote){
     statusBox.innerHTML='<p role="alert" style="color:var(--danger-ink)">An editorial note is required.</p>'
     note.focus()
     return
    }
    if(!wsId){
     statusBox.innerHTML='<p role="alert" style="color:var(--danger-ink)">Select a team workspace.</p>'
     return
    }
    submitBtn.disabled=true
    statusBox.innerHTML='<small class="muted">Submitting for review…</small>'
    try{
     let res
     if(restore){
      res=await apiRequest('/api/submissions/reverse',{
       method:'POST',
       body:{
        workspaceId:wsId,
        collectionCode:c,
        targetRevisionSha:restore,
        expectedBaseSha:data.head??null,
        proposedNote,
        idempotencyKey:newIdempotencyKey(),
       },
      })
     }else{
      let docId=null
      let revId=null
      if(syncState.document&&syncState.document.scopeType==='workspace'&&syncState.document.workspaceId===wsId&&syncState.collection===c){
       if(syncState.pendingEntry||syncState.dirty){
        const ok=await flushAutosave({force:true})
        if(!ok)throw new Error(syncState.statusDetail||'Could not save pending draft edits before submitting.')
       }
       docId=syncState.document.id
       revId=syncState.currentRevision?.id||syncState.document.currentRevisionId
      }else{
       const overlayGroups=snapshot(groupStore.get(c))
       const editorialEvents=(journals[c]?.log||[]).map(row=>row.event)
       const created=await apiRequest('/api/documents',{
        method:'POST',
        body:{
         scopeType:'workspace',
         workspaceId:wsId,
         collectionCode:c,
         sourceEditionId:sourceEditionIdFor(c),
         title:(syncState.title||(collections[c][1]+' submission')),
         initialGroups:overlayGroups,
         editorialEvents,
         basePublicRevisionSha:data.head??null,
         note:proposedNote,
         idempotencyKey:newIdempotencyKey(),
        },
       })
       docId=created.document.id
       revId=created.currentRevision?.id||created.document.currentRevisionId
      }
      res=await apiRequest('/api/submissions',{
       method:'POST',
       body:{
        workspaceId:wsId,
        documentId:docId,
        revisionId:revId,
        proposedNote,
        idempotencyKey:newIdempotencyKey(),
       },
      })
     }
     const sub=res.submission
     statusBox.innerHTML=`<div class="checks stack"><b>✓ Submitted for workspace review</b><small>Status: ${escapeHTML(sub.status)} · Digest ${escapeHTML((sub.submissionDigest||'').slice(0,10))}</small><a class="btn primary" href="#publish">Open Review &amp; Publication Queue →</a></div>`
     statusBox.querySelector('a')?.addEventListener('click',()=>dialog.close())
    }catch(err){
     submitBtn.disabled=false
     statusBox.innerHTML=`<p role="alert" style="color:var(--danger-ink)">${escapeHTML(err.message||'Could not submit for review')}</p>`
    }
   }
  }
 }
 dialog.showModal()
}
function historyCards(c,events){
 const allHistory=shared[c]?.history||[]
 return events.slice().reverse().map(event=>{
  const revLabel=revisionRefLabel(c,event.revision,allHistory)
  const baseLabel=event.base?revisionRefLabel(c,event.base,allHistory):'Source edition'
  const reversedBy=allHistory.find(e=>e.restore===event.revision)
  return `<details class="revision wb-stack">
  <summary>${escapeHTML(event.actor)} · ${new Date(event.time).toLocaleDateString()} · ${escapeHTML(revLabel)}</summary>
  <p>${escapeHTML(event.note)}</p>
  ${event.restore?'<small>Reverses '+escapeHTML(revisionRefLabel(c,event.restore,allHistory))+'</small>':''}
  ${reversedBy?'<small class="muted wb-muted">Reversed by '+escapeHTML(revisionRefLabel(c,reversedBy.revision,allHistory))+'</small>':''}
  <small>Approved · ${new Date(event.time).toLocaleString()} · ${escapeHTML(baseLabel)} → ${escapeHTML(revLabel)}</small>
  ${comparison(c,event)}
  <div class="row between wb-row wb-between"><span class="muted wb-muted">${escapeHTML(revLabel)}</span>
  ${reversedBy?'<b>Reversed</b>':`<button type="button" class="link wb-link" data-restore="${escapeHTML(event.revision)}">Propose reversal</button>`}</div></details>`
 }).join('')
}
function bindRestores(container,c){
 for(const button of container.querySelectorAll('[data-restore]'))button.onclick=()=>{
  const event=shared[c].history.find(e=>e.revision===button.dataset.restore)
  if(event)reviewBatch(c,{remove:event.add,add:event.remove},event.revision)
 }
}
function panelTabs(c,pane){
 const tabs=document.createElement('div')
 tabs.className='paneltabs wb-choices'
 tabs.innerHTML=['References','History','Proofs'].map((name,i)=>`<button type="button" aria-pressed="${!i}">${name}</button>`).join('')
 pane.prepend(tabs)
 pane.insertAdjacentHTML('beforeend','<div class="timeline wb-scroll wb-rows" hidden></div>')
 for(const button of tabs.children)button.onclick=()=>{
  for(const tab of tabs.children)tab.setAttribute('aria-pressed',tab===button)
  pane.dataset.tab=button.textContent
  const rawId=pane.dataset.block?.split('/').slice(1).join('/')
  const cur=(typeof resolveEditionBlock==='function'&&rawId&&resolveEditionBlock(c,pane.dataset.edition||edition[c],rawId)?.block)||blocks.get(pane.dataset.block)
  showTimeline(c,pane,cur)
  if(button.textContent!=='References'&&typeof isStaticEnvironment==='function'&&!isStaticEnvironment()){
   loadPublicHistory().then(changed=>{
    if(changed&&pane.isConnected&&pane.dataset.tab===button.textContent){
     showTimeline(c,pane,cur)
    }
   }).catch(()=>{})
  }
 }
}
function showTimeline(c,pane,b){
 const tab=pane.dataset.tab||'References',box=pane.querySelector('.timeline')
 const references=tab==='References'
 for(const el of pane.querySelectorAll('.refcount,.reflist,.refnote'))el.hidden=!references
 pane.querySelector('.refheader h2').textContent=references?'Referenced by':tab
 box.hidden=references
 if(references||!b)return
 const affected=shared[c].history.filter(event=>[...event.add,...event.remove].some(r=>r.children.some(id=>{
  const item=blocks.get(c+'/'+id)
  return item===b||b.owner&&item?.owner===b.owner
 })))
 const num=b.owner||b.num||''
 const flags=(publicHistoryState.verificationFlags||[]).filter(f=>
  f.collectionCode===c&&((f.blockId&&f.blockId===b.id)||(num&&f.provisionNum===num)||(!f.blockId&&!f.provisionNum))
 )
 const canReverify=typeof isSignedIn==='function'&&isSignedIn()&&(authState.workspaces||[]).some(w=>canMemberCapability(w,'review',c)||canMemberCapability(w,'approval',c))

 if(tab==='Proofs'){
  const flagsHtml=flags.map(f=>`<div class="pub-flag wb-stack">
   <div class="wb-row wb-between"><span class="wb-status" data-kind="${f.status==='flagged'?'warn':(f.status==='reverified'?'ok':'')}">${f.status==='flagged'?'Needs verification':(f.status==='reverified'?'Reverified':'Dismissed')}</span>
   <small class="wb-muted">${escapeHTML(f.triggerType==='legislative_enactment'?'Legislative enactment':'Structure update')}</small></div>
   <p>${escapeHTML(f.reason||'Passage structure or text changed; reverify dependent models.')}</p>
   <small class="wb-muted">${f.provisionNum?'§ '+escapeHTML(f.provisionNum)+' · ':''}${new Date(f.createdAt).toLocaleDateString()}</small>
   ${f.status==='flagged'&&canReverify?`<button type="button" class="wb-button reverify-flag-btn" data-flag-id="${escapeHTML(f.id)}">Mark reverified</button>`:''}
  </div>`).join('')
  box.innerHTML=`<b>Verification history</b>
   ${flagsHtml||'<p>No verification alerts are flagged for this passage.</p>'}
   ${affected.length?'<p class="wb-muted">Review model assumptions against the changed structure before relying on results.</p>':''}`
  for(const btn of box.querySelectorAll('.reverify-flag-btn')){
   btn.onclick=async()=>{
    btn.disabled=true
    try{
     await apiRequest('/api/verification-flags/'+encodeURIComponent(btn.dataset.flagId)+'/reverify',{method:'POST',body:{}})
     await loadPublicHistory(true)
     showTimeline(c,pane,b)
    }catch(err){
     btn.disabled=false
     alert(err.message||'Could not mark flag reverified')
    }
   }
  }
 }else{
  const eds=typeof getCollectionEditions==='function'?getCollectionEditions(c):[]
  const legFromServer=(publicHistoryState.legislativeHistory||[]).filter(e=>e.collectionCode===c)
  const edsHtml=eds.filter(e=>e.approvalDate||e.effectiveDate||e.enactingAuthority||eds.length>1).map(e=>{
   const st=e.status==='adopted_pending_effective'?'Adopted — effective '+(e.effectiveDate||e.editionDate):(e.status==='superseded'?'Superseded':'Effective')
   const firstId=(editionStreams[c]?.[e.editionDate]?.[0]?.id)||b.id
   return `<div class="wb-stack"><div class="wb-row wb-between"><b>${escapeHTML(e.editionDate)}</b><span class="wb-status" data-kind="${e.status==='effective'?'ok':(e.status==='adopted_pending_effective'?'warn':'')}">${escapeHTML(st)}</span></div>
   ${e.enactingAuthority?`<small>${escapeHTML(e.enactingAuthority)}</small>`:''}
   ${e.approvalDate?`<small class="wb-muted">Approved ${escapeHTML(e.approvalDate)}${e.effectiveDate?' · Effective '+escapeHTML(e.effectiveDate):''}</small>`:''}
   <a class="wb-link" href="#code/${escapeHTML(e.editionDate)}/${c}/${escapeHTML(firstId)}">Open edition →</a></div>`
  }).join('')
  const legHtml=legFromServer.map(ev=>`<div class="wb-stack"><b>${escapeHTML(ev.enactingAuthority||ev.action||'Enacted amendment')}</b>
   <small class="wb-muted">${ev.targetEditionDate?escapeHTML(ev.targetEditionDate)+' · ':''}${ev.createdAt?new Date(ev.createdAt).toLocaleDateString():''}</small>
   ${ev.voteRecord?`<small>${escapeHTML(ev.voteRecord)}</small>`:''}</div>`).join('')
  box.innerHTML=`<b>Legislative history</b>
   <p><a class="wb-link" href="${href(c,1)}">View source edition’s legislative history →</a></p>
   ${edsHtml}${legHtml}
   <b>Published editorial history</b>${historyCards(c,affected)||'<p>No published structural changes for this passage.</p>'}`
  bindRestores(box,c)
 }
}