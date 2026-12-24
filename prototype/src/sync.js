// Server draft synchronization, drafts browser, autosave state machine, and preferences sync.
function isStaticEnvironment(){
 return location.protocol==='file:'||location.hostname==='lex.local'||location.hostname.endsWith('.github.io')
}

const authState={
 initialized:false,
 staticMode:isStaticEnvironment(),
 authenticated:false,
 user:null,
 csrfToken:null,
 workspaces:[],
 activeWorkspaceId:null,
 oidcEnabled:false,
 preferences:null,
 pendingInviteToken:null,
}

function isSignedIn(){
 return Boolean(authState.authenticated&&authState.user&&!authState.staticMode)
}

async function apiRequest(url,opts={}){
 const method=(opts.method||'GET').toUpperCase()
 const headers={'Accept':'application/json',...(opts.headers||{})}
 let body=opts.body
 if(body!==undefined&&typeof body!=='string'){
  headers['Content-Type']='application/json'
  body=JSON.stringify(body)
 }
 if(!opts.skipCsrf&&['POST','PUT','PATCH','DELETE'].includes(method)){
  if(authState.csrfToken)headers['X-CSRF-Token']=authState.csrfToken
 }
 let res
 try{
  res=await fetch(url,{method,headers,body,credentials:'same-origin'})
 }catch(e){
  const err=new Error('Network unavailable')
  err.isNetworkError=true
  err.status=0
  throw err
 }
 const text=await res.text()
 let data=null
 try{data=text?JSON.parse(text):null}catch{data={error:text}}
 if(!res.ok){
  const err=new Error((data&&data.error)||res.statusText||'Request failed')
  err.status=res.status
  err.data=data
  throw err
 }
 return data
}

const syncState={
 document:null,
 currentRevision:null,
 collection:null,
 scopeType:'personal',
 workspaceId:null,
 title:'',
 status:'idle',
 statusDetail:'',
 dirty:false,
 pendingEntry:null,
 conflictServerRevision:null,
 revisions:[],
 staleBase:null,
 loadedCollection:null,
 forceNewDraft:null,
 lastSavedAt:null,
 saveTimer:null,
 prefTimer:null,
 inFlight:false,
 structureRefresh:null,
}

function sourceEditionIdFor(c){
 return c+':'+edition[c]
}

function pendingKeyPrefix(userId){
 return 'lex:pending:'+userId+':'
}

function pendingStorageKey(userId,docIdOrNew){
 return pendingKeyPrefix(userId)+docIdOrNew
}

function savePendingToStorage(entry){
 if(!entry||!entry.boundUserId)return
 const key=pendingStorageKey(entry.boundUserId,entry.documentId||('new:'+entry.collectionCode))
 try{localStorage.setItem(key,JSON.stringify(entry))}catch{}
}

function clearPendingFromStorage(userId,docIdOrNew){
 if(!userId||!docIdOrNew)return
 try{localStorage.removeItem(pendingStorageKey(userId,docIdOrNew))}catch{}
}

function clearAllUserPending(userId){
 if(!userId)return
 try{
  const prefix=pendingKeyPrefix(userId)
  for(const k of Object.keys(localStorage)){
   if(k.startsWith(prefix)||k.startsWith('lex:session:'))localStorage.removeItem(k)
  }
 }catch{}
}

function loadPendingForDocument(userId,docIdOrNew){
 if(!userId||!docIdOrNew)return null
 try{
  const raw=localStorage.getItem(pendingStorageKey(userId,docIdOrNew))
  if(!raw)return null
  const parsed=JSON.parse(raw)
  if(!parsed||parsed.boundUserId!==userId)return null
  return parsed
 }catch{return null}
}

function listPendingForUser(userId){
 if(!userId)return []
 const prefix=pendingKeyPrefix(userId)
 const list=[]
 try{
  for(const k of Object.keys(localStorage)){
   if(!k.startsWith(prefix))continue
   try{
    const parsed=JSON.parse(localStorage.getItem(k))
    if(parsed&&parsed.boundUserId===userId)list.push({key:k,entry:parsed})
   }catch{}
  }
 }catch{}
 return list
}

function hasUnsavedServerEdits(){
 if(!isSignedIn())return false
 return Boolean(syncState.dirty||syncState.pendingEntry||syncState.status==='saving'||syncState.status==='offline'||syncState.status==='conflict'||syncState.status==='expired-session')
}

function confirmDiscardPending(actionLabel='leave this draft'){
 if(!hasUnsavedServerEdits())return true
 return confirm('You have unsaved or pending draft changes. Discard or leave '+actionLabel+'?')
}

function newIdempotencyKey(){
 if(typeof crypto!=='undefined'&&typeof crypto.randomUUID==='function')return crypto.randomUUID()
 return Date.now().toString(36)+'-'+Math.random().toString(36).slice(2,12)
}

function baseGroupsFromHistory(c,baseSha){
 if(!baseSha)return {found:true,groups:[]}
 const history=shared[c]?.history||[]
 const idx=history.findIndex(row=>row.revision===baseSha)
 if(idx===-1)return {found:false,groups:[]}
 let active=[]
 for(let i=0;i<=idx;i++){
  active=applyDelta(c,active,history[i])
 }
 return {found:true,groups:active}
}

function normalizeOverlayGroups(groups){
 if(!Array.isArray(groups))return []
 return groups.map(g=>({
  type:g?.type,
  children:Array.isArray(g?.children)?[...g.children]:[],
  parent:g?.parent??null,
  numbering:g?.numbering,
  citation:g?.citation,
 }))
}

function tryReplayServerEvents(c,events,seedRecords,expectedOverlayGroups){
 if(!Array.isArray(events)||!events.length)return false
 try{
  seedDraft(c,seedRecords)
  for(const ev of events){
   if(!replay(c,ev))return false
  }
  if(!same(snapshot(groupStore.get(c)),normalizeOverlayGroups(expectedOverlayGroups)))return false
  return true
 }catch{return false}
}

function hydrateServerDraft(doc,rev,opts={}){
 const c=doc.collectionCode
 const overlayGroups=normalizeOverlayGroups(rev?.overlayGroups)
 const events=Array.isArray(rev?.editorialEvents)?rev.editorialEvents:[]
 const baseSha=rev?.basePublicRevisionSha??null
 const baseInfo=baseGroupsFromHistory(c,baseSha)
 const replayed=baseInfo.found&&tryReplayServerEvents(c,events,baseInfo.groups,overlayGroups)
 if(!replayed){
  seedDraft(c,overlayGroups)
 }
 syncState.document=doc
 syncState.currentRevision=rev||null
 syncState.collection=c
 syncState.loadedCollection=c
 syncState.scopeType=doc.scopeType
 syncState.workspaceId=doc.workspaceId||null
 syncState.title=doc.title
 syncState.status='saved'
 syncState.statusDetail=''
 syncState.dirty=false
 syncState.pendingEntry=null
 syncState.conflictServerRevision=null
 syncState.lastSavedAt=rev?.createdAt||doc.updatedAt||null
 const headSha=shared[c]?.head??null
 syncState.staleBase=baseSha!==headSha?{base:baseSha,head:headSha}:null

 if(isSignedIn()&&!opts.ignorePending){
  const pending=loadPendingForDocument(authState.user.id,doc.id)
  if(pending&&pending.boundUserId===authState.user.id){
   try{
    seedDraft(c,pending.overlayGroups||[])
    syncState.pendingEntry=pending
    syncState.dirty=true
    syncState.status='offline'
    syncState.statusDetail='Recovered unsaved offline changes'
   }catch{}
  }
 }
}

function enterUnsavedDraftBuffer(c,opts={}){
 const initialGroups=opts.initialGroups||shared[c].active||[]
 seedDraft(c,initialGroups)
 syncState.document=null
 syncState.currentRevision=null
 syncState.collection=c
 syncState.loadedCollection=c
 syncState.scopeType=opts.scopeType||'personal'
 syncState.workspaceId=opts.workspaceId||null
 syncState.title=opts.title||(collections[c][1]+' draft')
 syncState.status='idle'
 syncState.statusDetail=''
 syncState.dirty=false
 syncState.pendingEntry=null
 syncState.conflictServerRevision=null
 syncState.revisions=[]
 syncState.staleBase=null
 syncState.lastSavedAt=null
 if(isSignedIn()&&!opts.ignorePending){
  const pending=loadPendingForDocument(authState.user.id,'new:'+c)
  if(pending&&pending.boundUserId===authState.user.id){
   try{
    seedDraft(c,pending.overlayGroups||[])
    syncState.pendingEntry=pending
    syncState.dirty=true
    syncState.status='offline'
    syncState.statusDetail='Recovered unsaved offline changes'
   }catch{}
  }
 }
}

function resetInMemoryDraftsToPublic(){
 clearTimeout(syncState.saveTimer)
 clearTimeout(syncState.prefTimer)
 syncState.document=null
 syncState.currentRevision=null
 syncState.collection=null
 syncState.loadedCollection=null
 syncState.scopeType='personal'
 syncState.workspaceId=null
 syncState.title=''
 syncState.status='idle'
 syncState.statusDetail=''
 syncState.dirty=false
 syncState.pendingEntry=null
 syncState.conflictServerRevision=null
 syncState.revisions=[]
 syncState.staleBase=null
 syncState.forceNewDraft=null
 syncState.lastSavedAt=null
 for(const c of codes){
  seedDraft(c,shared[c].active)
  if(journals[c]){
   journals[c].stale=null
   journals[c].invalid=false
  }
 }
}

function onLocalEditorialChange(c){
 if(!isSignedIn())return
 syncState.collection=c
 syncState.loadedCollection=c
 syncState.dirty=true
 if(syncState.status==='conflict'){
  syncState.statusDetail='Local edits updated; resolve conflict to save.'
  renderSyncStatus()
  return
 }
 const idempotencyKey=syncState.pendingEntry?.idempotencyKey||newIdempotencyKey()
 const overlayGroups=snapshot(groupStore.get(c))
 const editorialEvents=journals[c].log.map(row=>row.event)
 const entry={
  documentId:syncState.document?.id||null,
  boundUserId:authState.user.id,
  scopeType:syncState.document?syncState.document.scopeType:(syncState.scopeType||'personal'),
  workspaceId:syncState.document?syncState.document.workspaceId:(syncState.workspaceId||null),
  collectionCode:c,
  sourceEditionId:sourceEditionIdFor(c),
  expectedRevision:syncState.document?syncState.document.currentRevisionNumber:0,
  idempotencyKey,
  basePublicRevisionSha:syncState.currentRevision?(syncState.currentRevision.basePublicRevisionSha??null):(shared[c].head??null),
  overlayGroups,
  editorialEvents,
  note:'',
  title:syncState.title||(collections[c][1]+' draft'),
  updatedAt:Date.now(),
 }
 syncState.pendingEntry=entry
 savePendingToStorage(entry)
 if(syncState.status==='expired-session'){
  renderSyncStatus()
  return
 }
 clearTimeout(syncState.saveTimer)
 syncState.saveTimer=setTimeout(()=>flushAutosave(),600)
 renderSyncStatus()
}

async function flushAutosave(opts={}){
 clearTimeout(syncState.saveTimer)
 if(!isSignedIn())return false
 const pending=syncState.pendingEntry
 if(!pending)return true
 if(pending.boundUserId!==authState.user.id){
  syncState.pendingEntry=null
  syncState.dirty=false
  syncState.status='idle'
  renderSyncStatus()
  return false
 }
 if(syncState.inFlight)return false
 if(!opts.force&&syncState.status==='conflict')return false
 if(!opts.force&&syncState.status==='expired-session')return false
 if(typeof navigator!=='undefined'&&navigator.onLine===false){
  syncState.status='offline'
  syncState.statusDetail='Offline · edits queued in this browser'
  renderSyncStatus()
  return false
 }

 syncState.inFlight=true
 syncState.status='saving'
 syncState.statusDetail='Saving draft…'
 renderSyncStatus()

 try{
  let res
  if(!pending.documentId){
   res=await apiRequest('/api/documents',{
    method:'POST',
    body:{
     scopeType:pending.scopeType||'personal',
     workspaceId:pending.scopeType==='workspace'?pending.workspaceId:null,
     collectionCode:pending.collectionCode,
     sourceEditionId:pending.sourceEditionId,
     title:pending.title||(collections[pending.collectionCode][1]+' draft'),
     initialGroups:pending.overlayGroups,
     editorialEvents:pending.editorialEvents,
     basePublicRevisionSha:pending.basePublicRevisionSha,
     note:pending.note||'',
     idempotencyKey:pending.idempotencyKey,
    },
   })
  }else{
   res=await apiRequest('/api/documents/'+encodeURIComponent(pending.documentId)+'/revisions',{
    method:'POST',
    body:{
     expectedRevision:pending.expectedRevision,
     idempotencyKey:pending.idempotencyKey,
     sourceEditionId:pending.sourceEditionId,
     basePublicRevisionSha:pending.basePublicRevisionSha,
     overlayGroups:pending.overlayGroups,
     editorialEvents:pending.editorialEvents,
     note:pending.note||'',
    },
   })
  }

  if(!isSignedIn()||authState.user.id!==pending.boundUserId){
   syncState.inFlight=false
   return false
  }

  clearPendingFromStorage(pending.boundUserId,'new:'+pending.collectionCode)
  if(pending.documentId)clearPendingFromStorage(pending.boundUserId,pending.documentId)
  const doc=res.document
  const rev=res.currentRevision||res.revision
  if(doc?.id)clearPendingFromStorage(pending.boundUserId,doc.id)

  syncState.document=doc
  syncState.currentRevision=rev
  syncState.collection=doc.collectionCode
  syncState.loadedCollection=doc.collectionCode
  syncState.scopeType=doc.scopeType
  syncState.workspaceId=doc.workspaceId||null
  syncState.title=doc.title
  syncState.pendingEntry=null
  syncState.conflictServerRevision=null
  syncState.dirty=false
  syncState.status='saved'
  syncState.statusDetail=''
  syncState.lastSavedAt=rev?.createdAt||new Date().toISOString()
  syncState.inFlight=false
  await refreshDocumentRevisions(doc.id).catch(()=>{})
  renderSyncStatus()
  if(typeof syncState.structureRefresh==='function')syncState.structureRefresh()
  return true
 }catch(err){
  syncState.inFlight=false
  if(err.status===401){
   syncState.status='expired-session'
   // Preserve the pending change and reauthentication controls, lock editing.
   document.querySelectorAll('.sourcepane, .editwrap .tools, .inspector > :not(#sync-status)').forEach(el=>el.inert=true)
   document.querySelector('dialog.groupdialog[open]')?.close()
   syncState.statusDetail='Session expired · edits preserved locally for '+authState.user.email
   if(typeof renderAccountHeader==='function')renderAccountHeader()
  }else if(err.status===409){
   syncState.status='conflict'
   syncState.conflictServerRevision=err.data?.currentRevision||null
   syncState.statusDetail='Conflict with revision '+(syncState.conflictServerRevision?.revisionNumber??'newer')
  }else if(err.isNetworkError||err.status===0){
   syncState.status='offline'
   syncState.statusDetail='Offline · edits queued for sync'
  }else{
   syncState.status='offline'
   syncState.statusDetail=err.message||'Could not save draft'
  }
  renderSyncStatus()
  return false
 }
}

async function resolveConflictKeepMine(){
 if(!isSignedIn()||!syncState.conflictServerRevision||!syncState.pendingEntry)return
 const c=syncState.collection||syncState.pendingEntry.collectionCode
 syncState.pendingEntry.expectedRevision=syncState.conflictServerRevision.revisionNumber
 syncState.pendingEntry.idempotencyKey=newIdempotencyKey()
 syncState.pendingEntry.overlayGroups=snapshot(groupStore.get(c))
 syncState.pendingEntry.editorialEvents=journals[c].log.map(row=>row.event)
 savePendingToStorage(syncState.pendingEntry)
 syncState.conflictServerRevision=null
 syncState.status='saving'
 await flushAutosave({force:true})
}

async function resolveConflictDiscardMine(){
 if(!isSignedIn()||!syncState.document)return
 const docId=syncState.document.id
 clearPendingFromStorage(authState.user.id,docId)
 syncState.pendingEntry=null
 syncState.conflictServerRevision=null
 syncState.dirty=false
 const data=await apiRequest('/api/documents/'+encodeURIComponent(docId))
 hydrateServerDraft(data.document,data.currentRevision,{ignorePending:true})
 await refreshDocumentRevisions(docId).catch(()=>{})
 if(typeof syncState.structureRefresh==='function')syncState.structureRefresh(true)
 else render()
}

async function refreshDocumentRevisions(docId){
 if(!isSignedIn()||!docId){syncState.revisions=[];return []}
 const data=await apiRequest('/api/documents/'+encodeURIComponent(docId)+'/revisions')
 syncState.revisions=Array.isArray(data?.revisions)?data.revisions:[]
 return syncState.revisions
}

async function restoreServerRevision(targetRevisionId){
 if(!isSignedIn()||!syncState.document)return
 if(hasUnsavedServerEdits()&&!confirm('Discard unsaved local edits and restore this revision?'))return
 const doc=syncState.document
 const res=await apiRequest('/api/documents/'+encodeURIComponent(doc.id)+'/restore',{
  method:'POST',
  body:{
   targetRevisionId,
   expectedRevision:doc.currentRevisionNumber,
   idempotencyKey:newIdempotencyKey(),
  },
 })
 const updatedDoc=res.document
 const updatedRev=res.currentRevision||res.revision
 hydrateServerDraft(updatedDoc,updatedRev,{ignorePending:true})
 await refreshDocumentRevisions(updatedDoc.id).catch(()=>{})
 if(typeof syncState.structureRefresh==='function')syncState.structureRefresh(true)
 else render()
}

async function autoResumeDraftForCollection(c){
 if(!isSignedIn())return false
 if(syncState.forceNewDraft&&syncState.forceNewDraft.collection===c){
  const opts=syncState.forceNewDraft
  syncState.forceNewDraft=null
  enterUnsavedDraftBuffer(c,opts)
  return true
 }
 if(syncState.document&&syncState.collection===c)return true
 if(syncState.loadedCollection===c&&syncState.document===null)return true

 try{
  const data=await apiRequest('/api/documents?collection='+encodeURIComponent(c))
  const edId=sourceEditionIdFor(c)
  const personal=(data?.documents||[]).filter(d=>d.scopeType==='personal'&&d.ownerUserId===authState.user.id&&d.sourceEditionId===edId)
  if(personal.length>0){
   const latest=personal[0]
   const detail=await apiRequest('/api/documents/'+encodeURIComponent(latest.id))
   hydrateServerDraft(detail.document,detail.currentRevision)
   await refreshDocumentRevisions(latest.id).catch(()=>{})
   return true
  }
 }catch{}
 enterUnsavedDraftBuffer(c)
 return false
}

async function openServerDraft(docId,targetRoute='structure'){
 if(!isSignedIn())return
 if(!confirmDiscardPending('open another draft'))return
 const detail=await apiRequest('/api/documents/'+encodeURIComponent(docId))
 hydrateServerDraft(detail.document,detail.currentRevision)
 await refreshDocumentRevisions(docId).catch(()=>{})
 const c=detail.document.collectionCode
 if(targetRoute==='read'){
  location.hash=href(c,1)
 }else{
  const targetHash='#structure/'+c+'/'+(detail.document.primaryProvisionId||streams[c][0].id)
  if(location.hash===targetHash)render()
  else location.hash=targetHash
 }
}

function renderSyncStatus(){
 const box=$('#sync-status')
 if(!box)return
 if(!isSignedIn()){
  box.hidden=true
  box.innerHTML=''
  return
 }
 box.hidden=false
 const doc=syncState.document
 const revNum=syncState.currentRevision?.revisionNumber??doc?.currentRevisionNumber
 const state=syncState.status
 let badgeClass='',label='',actions=''
 if(state==='saving'){
  badgeClass='amber'
  label='Saving…'
 }else if(state==='saved'){
  badgeClass='green'
  label='Saved · rev '+(revNum??1)
 }else if(state==='offline'){
  badgeClass='amber'
  label='Offline · edits queued locally'
  actions='<button type="button" class="btn sync-retry" id="sync-retry">Retry sync</button>'
 }else if(state==='expired-session'){
  badgeClass='amber'
  label='Session expired · edits preserved locally'
  actions='<a class="btn primary" href="#account" id="sync-reauth">Sign in to save</a>'
 }else if(state==='conflict'){
  badgeClass='amber'
  label='Conflict · newer revision on server'
 }else{
  badgeClass=''
  label=doc?('Draft · rev '+(revNum??1)):'Unsaved draft buffer (saves on first edit)'
 }

 let conflictPanel=''
 if(state==='conflict'){
  const srv=syncState.conflictServerRevision
  const c=syncState.collection||'g'
  const localGroups=snapshot(groupStore.get(c))
  const srvGroups=srv?.overlayGroups||[]
  conflictPanel=`<div class="conflict-panel" role="alert">
   <b>Revision conflict detected</b>
   <p class="muted">Server is at revision ${srv?.revisionNumber??'?'} (${escapeHTML(srv?.actorLabel||'another session')}) with ${srvGroups.length} group(s), while your local draft has ${localGroups.length} group(s).</p>
   <div class="stack" style="gap:8px;margin-top:8px">
    <button type="button" class="btn primary" id="conflict-keep">Keep mine &amp; save as next revision</button>
    <button type="button" class="btn" id="conflict-discard">Discard mine &amp; load server version</button>
   </div>
  </div>`
 }

 let stalePanel=''
 if(syncState.staleBase){
  stalePanel=`<div class="conflict-panel" role="status">
   <b>Base publication changed</b>
   <p class="muted">Draft base ${escapeHTML((syncState.staleBase.base||'original').slice(0,8))} differs from current published head ${escapeHTML((syncState.staleBase.head||'original').slice(0,8))}. Loaded server draft intact.</p>
  </div>`
 }

 box.innerHTML=`<div class="row between sync-row" data-sync-state="${escapeHTML(state)}">
  <span class="tag ${badgeClass}">${escapeHTML(label)}</span>
  ${syncState.pendingEntry&&state!=='saving'&&state!=='conflict'&&state!=='expired-session'?'<button type="button" class="link" id="sync-save-now">Save now</button>':''}
 </div>
 ${syncState.statusDetail?`<small class="muted">${escapeHTML(syncState.statusDetail)}</small>`:''}
 ${actions}
 ${stalePanel}
 ${conflictPanel}`

 const retry=$('#sync-retry')
 if(retry)retry.onclick=()=>flushAutosave({force:true})
 const saveNow=$('#sync-save-now')
 if(saveNow)saveNow.onclick=()=>flushAutosave({force:true})
 const keepBtn=$('#conflict-keep')
 if(keepBtn)keepBtn.onclick=()=>resolveConflictKeepMine()
 const discardBtn=$('#conflict-discard')
 if(discardBtn)discardBtn.onclick=()=>resolveConflictDiscardMine()
}

async function loadAndApplyPreferences(){
 if(!isSignedIn())return null
 try{
  const prefs=await apiRequest('/api/preferences')
  authState.preferences=prefs
  if(prefs.activeWorkspaceId&&authState.workspaces.some(w=>w.id===prefs.activeWorkspaceId)){
   authState.activeWorkspaceId=prefs.activeWorkspaceId
  }else if(prefs.activeWorkspaceId===null){
   authState.activeWorkspaceId=null
  }
  const savedCodes=prefs.uiPreferences?.openCodes
  if(Array.isArray(savedCodes)&&savedCodes.length){
   const valid=savedCodes.filter(c=>codes.includes(c))
   if(valid.length){
    openCodes.clear()
    for(const c of valid)openCodes.add(c)
   }
  }
  return prefs
 }catch{return null}
}

function schedulePreferencesSave(overrides={}){
 if(!isSignedIn())return
 clearTimeout(syncState.prefTimer)
 syncState.prefTimer=setTimeout(async()=>{
  if(!isSignedIn())return
  const prev=authState.preferences||{}
  const body={
   lastCollection:overrides.lastCollection!==undefined?overrides.lastCollection:(activeBlock?.c||prev.lastCollection||null),
   lastTopicSlug:overrides.lastTopicSlug!==undefined?overrides.lastTopicSlug:(activeBlock?slug(titleAt(activeBlock.c,activeBlock.n)):(prev.lastTopicSlug||null)),
   lastBlockId:overrides.lastBlockId!==undefined?overrides.lastBlockId:(activeBlock?.id||prev.lastBlockId||null),
   lastScrollY:overrides.lastScrollY!==undefined?overrides.lastScrollY:Math.max(0,Math.round(scrollY||0)),
   lastHash:overrides.lastHash!==undefined?overrides.lastHash:(location.hash||prev.lastHash||null),
   activeWorkspaceId:overrides.activeWorkspaceId!==undefined?overrides.activeWorkspaceId:(authState.activeWorkspaceId||null),
   uiPreferences:{
    ...(prev.uiPreferences||{}),
    ...(overrides.uiPreferences||{}),
    openCodes:[...openCodes],
   },
  }
  try{
   const saved=await apiRequest('/api/preferences',{method:'PUT',body})
   authState.preferences=saved
  }catch{}
 },700)
}

async function draftsView(){
 syncReader=null
 if(modal.open)modal.close()
 input.value=''
 if(authState.staticMode){
  view.innerHTML=`<div class="auth-wrap stack"><h1>Drafts</h1>
   <div class="panel pad stack"><p class="muted">Server draft sync is unavailable in static offline mode. Sign in to hosted Lex with staff access to edit structure. Existing local drafts can still be exported.</p>
   <div class="row"><a class="btn" href="#export-drafts">Export local drafts</a></div></div></div>`
  return
 }
 if(!isSignedIn()){
  view.innerHTML=`<div class="auth-wrap stack"><h1>Drafts</h1>
   <div class="panel pad stack"><p class="muted">Sign in to access your personal and team workspace drafts across devices.</p>
   <div class="row"><a class="btn primary" href="#account">Sign in</a><a class="btn" href="#export-drafts">Export browser-local drafts</a></div></div></div>`
  return
 }

 view.innerHTML=`<div class="auth-wrap stack"><h1>Drafts</h1><div class="panel pad"><p class="muted">Loading drafts…</p></div></div>`
 let documents=[]
 try{
  const data=await apiRequest('/api/documents')
  documents=data?.documents||[]
 }catch(err){
  if(location.hash.slice(1)!=='drafts')return
  view.innerHTML=`<div class="auth-wrap stack"><h1>Drafts</h1><div class="panel pad"><p role="alert">${escapeHTML(err.message||'Failed to load drafts')}</p></div></div>`
  return
 }
 if(location.hash.slice(1)!=='drafts')return

 const writableWorkspaces=authState.workspaces.filter(w=>w.kind==='team'&&w.effectiveCapabilities?.structural_editing)
 const grouped=new Map()
 grouped.set('personal',{label:'Personal drafts',docs:[]})
 for(const w of authState.workspaces){
  if(w.kind==='team')grouped.set(w.id,{label:w.name+' ('+w.role+')',docs:[]})
 }
 for(const doc of documents){
  const key=doc.scopeType==='personal'?'personal':(doc.workspaceId||'personal')
  if(!grouped.has(key))grouped.set(key,{label:doc.workspaceName||'Workspace',docs:[]})
  grouped.get(key).docs.push(doc)
 }

 const scopeOptions=['<option value="personal">Personal</option>',...writableWorkspaces.map(w=>`<option value="${escapeHTML(w.id)}">${escapeHTML(w.name)} (Team)</option>`)].join('')
 const colOptions=codes.map(c=>`<option value="${c}">${escapeHTML(collections[c][1])} (${edition[c]})</option>`).join('')

 const sectionsHtml=[...grouped.entries()].map(([key,group])=>{
  const rowsHtml=group.docs.length?group.docs.map(d=>`<div class="line between draft-row">
   <div><b>${escapeHTML(d.title)}</b>
   <small>${escapeHTML(collections[d.collectionCode]?.[1]||d.collectionCode)} · ${escapeHTML(d.sourceEditionId)} · Rev ${d.currentRevisionNumber} · ${escapeHTML(d.lastActorLabel||authState.user.displayName)} · ${new Date(d.updatedAt).toLocaleString()}</small></div>
   <div class="row"><button type="button" class="btn primary open-draft" data-doc-id="${escapeHTML(d.id)}" data-target="structure">Open in Structure</button><button type="button" class="btn open-draft" data-doc-id="${escapeHTML(d.id)}" data-target="read">Read</button></div>
  </div>`).join(''):'<div class="pad muted">No drafts in this scope yet.</div>'
  return `<section class="panel"><div class="toolbar row between"><h2>${escapeHTML(group.label)}</h2><span class="tag">${group.docs.length}</span></div>${rowsHtml}</section>`
 }).join('')

 view.innerHTML=`<div class="auth-wrap stack">
  <div class="row between"><div><h1>Drafts</h1><p class="muted">Private structural overlays organized by workspace.</p></div>
  <div class="row" style="flex-wrap:wrap"><a class="btn" href="#publish" id="drafts-publish-link">Review &amp; Publish</a><a class="btn" href="#import">Import local export</a><a class="btn" href="#export-drafts">Export local drafts</a></div></div>
  <section class="panel pad row between" style="flex-wrap:wrap;gap:12px">
   <div><b>POST 555 CMR 3.00 Review Workspace</b><small class="muted">Verify proposed POST baseline editions, co-edit alternative amendments, run Rule Lab comparisons, and export DOCX counsel packages.</small></div>
   <a class="btn primary" href="#post-review" id="drafts-post-review-link">Open POST Review</a>
  </section>
  <section class="panel pad stack">
   <h2>Create new draft</h2>
   <div class="two" style="margin:0">
    <label>Title<input class="bm-input" id="new-draft-title" placeholder="e.g. § 4-2-1 list cleanup" maxlength="300"></label>
    <label>Collection<select class="bm-select" id="new-draft-col">${colOptions}</select></label>
   </div>
   <div class="two" style="margin:0">
    <label>Workspace scope<select class="bm-select" id="new-draft-scope">${scopeOptions}</select></label>
    <div class="row" style="align-items:end"><button type="button" class="btn primary" id="create-draft-btn">Create draft</button></div>
   </div>
   <div id="new-draft-err" role="alert" class="muted"></div>
  </section>
  ${sectionsHtml}
 </div>`

 $('#create-draft-btn').onclick=async()=>{
  const col=$('#new-draft-col').value
  const scopeVal=$('#new-draft-scope').value
  const title=($('#new-draft-title').value||'').trim()||(collections[col][1]+' draft')
  const scopeType=scopeVal==='personal'?'personal':'workspace'
  const workspaceId=scopeType==='workspace'?scopeVal:null
  const errBox=$('#new-draft-err')
  errBox.textContent=''
  try{
   const res=await apiRequest('/api/documents',{
    method:'POST',
    body:{
     scopeType,
     workspaceId,
     collectionCode:col,
     sourceEditionId:sourceEditionIdFor(col),
     title,
     initialGroups:[],
     editorialEvents:[],
     basePublicRevisionSha:shared[col]?.head??null,
     idempotencyKey:newIdempotencyKey(),
    },
   })
   hydrateServerDraft(res.document,res.currentRevision,{ignorePending:true})
   await refreshDocumentRevisions(res.document.id).catch(()=>{})
   location.hash='#structure/'+col+'/'+streams[col][0].id
  }catch(err){
   errBox.textContent=err.message||'Could not create draft'
  }
 }

 view.querySelectorAll('.open-draft').forEach(btn=>{
  btn.onclick=()=>openServerDraft(btn.dataset.docId,btn.dataset.target)
 })
}

window.addEventListener('online',()=>{
 if(isSignedIn()&&syncState.pendingEntry&&syncState.status==='offline'){
  flushAutosave({force:true})
 }
})

window.addEventListener('beforeunload',e=>{
 if(hasUnsavedServerEdits()){
  e.preventDefault()
  e.returnValue=''
 }
})

document.addEventListener('click',e=>{
 if(e.target.closest('.branchbtn')&&isSignedIn()){
  schedulePreferencesSave()
 }
})

window.addEventListener('scroll',()=>{
 if($('#law')&&isSignedIn()){
  schedulePreferencesSave({lastScrollY:Math.max(0,Math.round(scrollY||0))})
 }
},{passive:true})
