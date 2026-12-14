// Milestone 3: In-app Review, Publication & Enacted Amendment Console (#15, #18, #20).

const pubState={
 subtab:'structure', // 'structure' | 'amendments' | 'jobs'
 workspaceId:null,
 collectionFilter:'', // '' | 'g' | 'p' | 'h' | 'z'
 capabilities:null,
 submissions:[],
 submissionDetails:{},
 documents:[],
 enactedAmendments:[],
 enactedDetails:{},
 amendmentDrafts:[],
 jobs:[],
 activeJobId:null,
 confirmTarget:null, // { targetType: 'structure'|'amendment', id, title, collectionCode, note, editionDate, digest }
 pollTimer:null,
 feedback:null, // { kind: 'ok'|'err', text }
 draftProvisions:[{provisionNum:'',targetBlockId:'',text:''}],
}

function stopPublishPolling(){
 if(pubState.pollTimer){
  clearTimeout(pubState.pollTimer)
  pubState.pollTimer=null
 }
}

function pubJobStageInfo(status){
 const steps=[
  {key:'queued',label:'Queued'},
  {key:'committed',label:'Recorded'},
  {key:'deploying',label:'Updating public reader'},
  {key:'verified',label:'Verified live'},
 ]
 const idxMap={queued:0,committed:1,deploying:2,verified:3,failed:2}
 const activeIdx=idxMap[status]??0
 return {steps,activeIdx,failed:status==='failed'}
}

function renderPubJobStepper(job){
 const {steps,activeIdx,failed}=pubJobStageInfo(job.status)
 return `<div class="pub-stepper" role="status" aria-label="Publication progress">
  ${steps.map((st,i)=>{
   let cls='pub-step'
   if(failed&&i===activeIdx)cls+=' failed'
   else if(job.status==='verified'||i<activeIdx)cls+=' done'
   else if(i===activeIdx)cls+=' active'
   return `<span class="${cls}">${escapeHTML(st.label)}</span>`
  }).join('')}
  ${failed?'<span class="pub-step failed">Failed</span>':''}
 </div>`
}

function pubStatusTagClass(status){
 if(status==='approved'||status==='certified'||status==='verified'||status==='published'||status==='reconciled')return 'green'
 if(status==='pending_review'||status==='queued'||status==='committed'||status==='deploying'||status==='draft_reconciliation'||status==='returned')return 'amber'
 return ''
}

function pubVerifiedLinkForJob(job){
 if(job.verifiedUrl){
  try{
   const u=new URL(job.verifiedUrl,location.href)
   if(u.hash)return u.hash
  }catch{}
 }
 const c=job.collectionCode||'g'
 const edDate=job.targetEditionDate||job.editionDate||edition[c]
 const firstId=streams[c]?.[0]?.id||'p1-b1'
 return '#code/'+edDate+'/'+c+'/'+firstId
}

function renderSubmissionComparisonHtml(detail){
 const groups=detail?.comparison||[]
 if(!groups.length)return '<small class="muted">No provision changes recorded.</small>'
 return `<div class="stack pub-compare">${groups.map(sec=>`<div class="diff">
  <b>${escapeHTML(sec.sectionLabel)}</b>
  ${(sec.provisions||[]).map(p=>`<div style="margin-top:6px">
   <small>${escapeHTML(p.blockId)} · ${escapeHTML(p.beforeState)} → ${escapeHTML(p.afterState)}</small>
   <p>${escapeHTML(p.text)}</p>
  </div>`).join('')}
 </div>`).join('')}</div>`
}

function renderEnactedComparisonHtml(item,detail=null){
 const cmp=detail?.comparison||item.comparison
 const rows=Array.isArray(cmp?.items)?cmp.items:(Array.isArray(cmp)?cmp:(item.discrepancySummary?.items||[]))
 const discrepancies=Array.isArray(cmp?.discrepancies)?cmp.discrepancies:(Array.isArray(item.discrepancySummary?.discrepancies)?item.discrepancySummary.discrepancies:[])
 const adopted=item.adoptedProvisions||[]
 const discBanner=discrepancies.length?`<div class="stack">${discrepancies.map(d=>`<small style="color:var(--danger-ink)">• ${escapeHTML(d.provisionNum?('§ '+d.provisionNum+': '):'')}${escapeHTML(d.reason||'Discrepancy')}</small>`).join('')}</div>`:''
 if(Array.isArray(rows)&&rows.length){
  return `${discBanner}<div class="stack pub-compare">${rows.map(r=>{
   const isDisc=r.mappingStatus==='unmapped'||r.mappingStatus==='ambiguous'||r.matchesDraft===false||r.hasDiscrepancy
   return `<div class="diff ${isDisc?'pub-discrepancy':''}">
   <div class="row between"><b>${escapeHTML(r.provisionNum||r.targetBlockId||r.blockId||'Provision')} · ${escapeHTML(r.operation||'modify')}</b>
   ${isDisc?'<span class="tag amber">Discrepancy</span>':'<span class="tag green">Matched</span>'}</div>
   <div class="pub-threeway">
    <div><small class="muted">Adopted text</small><p>${escapeHTML(r.adoptedText??r.text??'')}</p></div>
    <div><small class="muted">Draft text</small><p>${escapeHTML(r.draftText??'—')}</p></div>
    <div><small class="muted">Current law</small><p>${escapeHTML(r.currentLawText??r.currentText??'—')}</p></div>
   </div>
  </div>`
  }).join('')}</div>`
 }
 if(Array.isArray(adopted)&&adopted.length){
  return `${discBanner}<div class="stack pub-compare">${adopted.map(p=>`<div class="diff">
   <b>${escapeHTML(p.provisionNum||p.targetBlockId||'Provision')}</b>
   <p>${escapeHTML(p.text||'')}</p>
  </div>`).join('')}</div>`
 }
 return '<small class="muted">No adopted provisions loaded.</small>'
}

async function publishView(hash='publish'){
 syncReader=null
 stopPublishPolling()
 if(modal.open)modal.close()
 input.value=''

 const parts=hash.split('/')
 if(['structure','amendments','jobs'].includes(parts[1]))pubState.subtab=parts[1]

 if(authState.staticMode){
  view.innerHTML=`<div class="auth-wrap stack">
   <h1>Review &amp; Publication</h1>
   <section class="panel pad stack">
    <p class="muted">Review, approval, and publication require signing in to hosted Lex. This static offline build displays published municipal code and supports local Structure drafts only.</p>
    <div class="row"><a class="btn primary" href="#structure">Open Structure editor</a><a class="btn" href="#export-drafts">Export local drafts</a></div>
   </section>
  </div>`
  return
 }

 if(!isSignedIn()){
  view.innerHTML=`<div class="auth-wrap stack">
   <h1>Review &amp; Publication</h1>
   <section class="panel pad stack">
    <p class="muted">Sign in to an authorized Town workspace account to review structural submissions, manage enacted amendments, and publish updates to the public municipal code.</p>
    <div class="row"><a class="btn primary" href="#account">Sign in to Lex →</a><a class="btn" href="#library">Return to Library</a></div>
   </section>
  </div>`
  return
 }

 const workspaces=authState.workspaces||[]
 const teamWorkspaces=workspaces.filter(w=>w.kind==='team')
 if(!pubState.workspaceId||!workspaces.some(w=>w.id===pubState.workspaceId)){
  const active=activeWorkspaceObj()
  pubState.workspaceId=(active?.kind==='team'?active.id:(teamWorkspaces[0]?.id||active?.id||''))
 }
 const ws=workspaces.find(w=>w.id===pubState.workspaceId)||null

 view.innerHTML=`<div class="auth-wrap pub-wrap stack"><h1>Review &amp; Publication</h1><div class="panel pad"><p class="muted">Loading publication console…</p></div></div>`

 try{
  const wsParam=ws?('?workspaceId='+encodeURIComponent(ws.id)):''
  const [capRes,subRes,docRes,eaRes,jobRes,amRes]=await Promise.all([
   apiRequest('/api/publications/capabilities').catch(()=>({configured:false,mode:'disabled',reason:'Publication capabilities could not be checked.'})),
   ws?apiRequest('/api/submissions'+wsParam).catch(()=>({submissions:[]})):Promise.resolve({submissions:[]}),
   ws?apiRequest('/api/documents'+wsParam).catch(()=>({documents:[]})):Promise.resolve({documents:[]}),
   ws?apiRequest('/api/enacted-amendments'+wsParam).catch(()=>({enactedAmendments:[]})):Promise.resolve({enactedAmendments:[]}),
   ws?apiRequest('/api/publications'+wsParam).catch(()=>({jobs:[]})):Promise.resolve({jobs:[]}),
   ws?apiRequest('/api/amendments'+wsParam).catch(()=>({drafts:[]})):Promise.resolve({drafts:[]}),
  ])
  await loadPublicHistory(true).catch(()=>{})
  pubState.capabilities=capRes
  pubState.submissions=Array.isArray(subRes?.submissions)?subRes.submissions:[]
  pubState.documents=(Array.isArray(docRes?.documents)?docRes.documents:[]).filter(d=>d.scopeType==='workspace'&&(!ws||d.workspaceId===ws.id))
  pubState.enactedAmendments=Array.isArray(eaRes?.enactedAmendments)?eaRes.enactedAmendments:(Array.isArray(eaRes?.amendments)?eaRes.amendments:[])
  pubState.jobs=Array.isArray(jobRes?.jobs)?jobRes.jobs:[]
  pubState.amendmentDrafts=Array.isArray(amRes?.drafts)?amRes.drafts:[]

  const detailTargets=pubState.submissions.filter(s=>s.status==='pending_review'||s.status==='approved').slice(0,12)
  await Promise.all(detailTargets.map(async s=>{
   try{pubState.submissionDetails[s.id]=await apiRequest('/api/submissions/'+encodeURIComponent(s.id))}catch{}
  }))
  const eaTargets=pubState.enactedAmendments.slice(0,8)
  await Promise.all(eaTargets.map(async ea=>{
   try{pubState.enactedDetails[ea.id]=await apiRequest('/api/enacted-amendments/'+encodeURIComponent(ea.id))}catch{}
  }))
 }catch(err){
  if(!location.hash.startsWith('#publish'))return
  view.innerHTML=`<div class="auth-wrap pub-wrap stack"><h1>Review &amp; Publication</h1><div class="panel pad"><p role="alert">${escapeHTML(err.message||'Could not load publication queue')}</p></div></div>`
  return
 }
 if(!location.hash.startsWith('#publish'))return
 renderPublishContent()
}

function renderPublishContent(){
 const workspaces=authState.workspaces||[]
 const ws=workspaces.find(w=>w.id===pubState.workspaceId)||null
 const col=pubState.collectionFilter
 const cap=pubState.capabilities||{configured:false,mode:'disabled',reason:'Public release channel status unknown.'}

 const filteredSubs=pubState.submissions.filter(s=>!col||s.collectionCode===col)
 const filteredEas=pubState.enactedAmendments.filter(e=>!col||e.collectionCode===col)
 const filteredJobs=pubState.jobs.filter(j=>!col||j.collectionCode===col)
 const filteredFlags=(publicHistoryState.verificationFlags||[]).filter(f=>!col||f.collectionCode===col)

 const activeJob=pubState.activeJobId?pubState.jobs.find(j=>j.id===pubState.activeJobId):pubState.jobs.find(j=>['queued','committed','deploying'].includes(j.status))
 const hasInflight=pubState.jobs.some(j=>['queued','committed','deploying'].includes(j.status))

 const feedbackHtml=pubState.feedback?`<div class="panel pad" role="${pubState.feedback.kind==='err'?'alert':'status'}" style="border-color:${pubState.feedback.kind==='err'?'var(--danger-border)':'var(--border)'};background:${pubState.feedback.kind==='err'?'var(--danger-bg)':'var(--open-bg)'};color:${pubState.feedback.kind==='err'?'var(--danger-ink)':'var(--open-ink)'}">${escapeHTML(pubState.feedback.text)}</div>`:''

 const confirmHtml=pubState.confirmTarget?`<section class="panel pad stack pub-confirm-box" id="pub-confirm-panel" role="region" aria-label="Confirm public release">
  <div class="row between"><h2>Confirm public publication</h2><button type="button" class="btn" id="pub-confirm-cancel">Cancel</button></div>
  <div class="note"><b>Audience: Public municipal code — visible to all residents and anonymous visitors</b><p>Publishing updates the live public reader for <b>${escapeHTML(collections[pubState.confirmTarget.collectionCode]?.[1]||pubState.confirmTarget.collectionCode)}</b> (${escapeHTML(pubState.confirmTarget.editionDate||'')}). Private drafts, review reasons, and workspace notes remain strictly private.</p></div>
  <div><b>${escapeHTML(pubState.confirmTarget.title)}</b>${pubState.confirmTarget.note?`<p class="muted">${escapeHTML(pubState.confirmTarget.note)}</p>`:''}</div>
  <label class="row" style="gap:8px"><input type="checkbox" id="pub-confirm-check"><span>I confirm this approved update is ready for public municipal release.</span></label>
  <div class="row"><button type="button" class="btn primary" id="pub-confirm-go" disabled>Confirm &amp; publish live</button></div>
 </section>`:''

 const activeJobHtml=activeJob?`<section class="panel pad stack" id="pub-live-job">
  <div class="row between"><b>Publication job · ${escapeHTML(collections[activeJob.collectionCode]?.[1]||activeJob.collectionCode)}</b>
  <span class="tag ${pubStatusTagClass(activeJob.status)}">${escapeHTML(activeJob.status)}</span></div>
  ${renderPubJobStepper(activeJob)}
  ${activeJob.status==='failed'?`<p role="alert" style="color:var(--danger-ink)">${escapeHTML(activeJob.errorMessage||'Publication failed.')}</p><div class="row"><button type="button" class="btn primary pub-retry-job" data-job-id="${escapeHTML(activeJob.id)}">Retry publication</button></div>`:''}
  ${activeJob.status==='verified'?`<div class="row between"><span class="muted">Verified live${activeJob.releaseRef?' · '+escapeHTML(activeJob.releaseRef):''}</span><a class="btn primary" href="${escapeHTML(pubVerifiedLinkForJob(activeJob))}">View verified public page →</a></div>`:''}
 </section>`:''

 let tabHtml=''
 if(pubState.subtab==='structure'){
  const submittableDocs=pubState.documents.filter(d=>(!col||d.collectionCode===col)&&canMemberCapability(ws,'submit',d.collectionCode))
  const submitCard=ws&&ws.kind==='team'&&submittableDocs.length?`<section class="panel pad stack">
   <h2>Submit workspace draft for review</h2>
   <div class="two" style="margin:0">
    <label>Workspace draft<select class="bm-select" id="pub-sub-doc">${submittableDocs.map(d=>`<option value="${escapeHTML(d.id)}">${escapeHTML(d.title)} (${escapeHTML(collections[d.collectionCode]?.[1]||d.collectionCode)} · Rev ${d.currentRevisionNumber})</option>`).join('')}</select></label>
    <label>Public editorial note<input class="bm-input" id="pub-sub-note" maxlength="500" placeholder="Explain the structural grouping change for the public log"></label>
   </div>
   <div class="row"><button type="button" class="btn primary" id="pub-sub-create">Submit for review</button><a class="btn" href="#structure">Open Structure editor</a></div>
  </section>`:''

  const cards=filteredSubs.length?filteredSubs.map(sub=>{
   const detail=pubState.submissionDetails[sub.id]
   const c=sub.collectionCode
   const canReview=canMemberCapability(ws,'review',c)||canMemberCapability(ws,'approval',c)
   const canApprove=canMemberCapability(ws,'approval',c)
   const canPublish=canMemberCapability(ws,'public_release',c)
   const allowSelf=Boolean(ws?.releasePolicy?.collections?.[c]?.allowSelfApproval??ws?.releasePolicy?.allowSelfApproval)
   const selfBlocked=!allowSelf&&sub.submittedBy===authState.user.id
   const currentRevRef=sub.currentPublicRevisionSha?revisionRefLabel(c,sub.currentPublicRevisionSha):'Source edition (initial)'
   const baseRevRef=sub.basePublicRevisionSha?revisionRefLabel(c,sub.basePublicRevisionSha):'Source edition (initial)'
   const staleBase=(sub.basePublicRevisionSha??null)!==(sub.currentPublicRevisionSha??null)&&(sub.status==='pending_review'||sub.status==='approved')

   return `<section class="panel pad stack pub-sub-card" data-sub-id="${escapeHTML(sub.id)}">
    <div class="row between" style="flex-wrap:wrap;gap:8px">
     <div><h3>${escapeHTML(sub.restoreTargetSha?('Reversal of '+revisionRefLabel(c,sub.restoreTargetSha)):(sub.documentTitle||(collections[c]?.[1]+' submission')))}</h3>
     <small class="muted">${escapeHTML(collections[c]?.[1]||c)} · Edition ${escapeHTML(sub.editionDate||edition[c])} · Submitted by ${escapeHTML(sub.submittedByLabel)} (${new Date(sub.submittedAt).toLocaleString()})</small></div>
     <span class="tag ${pubStatusTagClass(sub.status)}">${escapeHTML(sub.status.replace('_',' '))}</span>
    </div>
    <div class="two" style="margin:0">
     <div><small class="muted">Current public revision</small><div><b>${escapeHTML(currentRevRef)}</b></div></div>
     <div><small class="muted">Submission base</small><div><b>${escapeHTML(baseRevRef)}</b>${staleBase?' <span class="tag amber">Base advanced</span>':''}</div></div>
    </div>
    <div><small class="muted">Proposed public editorial note</small><p>${escapeHTML(sub.proposedNote)}</p></div>
    ${sub.decisionNote?`<div class="note" style="background:var(--pending-bg);color:var(--pending-ink)"><small><b>Private workspace note (never published)</b> · ${escapeHTML(sub.decidedByLabel||'Reviewer')}</small><p style="margin:4px 0 0">${escapeHTML(sub.decisionNote)}</p></div>`:''}
    ${sub.invalidationReason?`<small class="muted">Status reason: ${escapeHTML(sub.invalidationReason)}</small>`:''}
    ${detail?renderSubmissionComparisonHtml(detail):`<button type="button" class="btn pub-load-sub-detail" data-sub-id="${escapeHTML(sub.id)}">Load provision comparison</button>`}
    <div class="stack pub-sub-actions">
     ${(sub.status==='pending_review'||sub.status==='approved')&&canReview?`<div class="stack" style="gap:8px">
      <label>Private reviewer note (for return or approval log — never published)<textarea class="bm-textarea pub-decision-note" data-sub-id="${escapeHTML(sub.id)}" rows="2" placeholder="Optional for approval; required when returning for changes"></textarea></label>
      <div class="row" style="flex-wrap:wrap">
       ${sub.status==='pending_review'&&canApprove?`<button type="button" class="btn primary pub-approve-btn" data-sub-id="${escapeHTML(sub.id)}" ${selfBlocked?'disabled title="Self-approval disallowed by workspace policy"':''}>Approve revision</button>`:''}
       <button type="button" class="btn pub-return-btn" data-sub-id="${escapeHTML(sub.id)}">Return for changes</button>
       ${selfBlocked&&sub.status==='pending_review'&&canApprove?'<small class="muted">Another reviewer must approve (self-approval disabled).</small>':''}
      </div>
     </div>`:''}
     ${sub.status==='approved'&&canPublish?`<div class="row"><button type="button" class="btn primary pub-open-confirm" data-target-type="structure" data-id="${escapeHTML(sub.id)}">Publish to public code…</button></div>`:''}
    </div>
   </section>`
  }).join(''):`<section class="panel pad"><p class="muted">No structural submissions in this workspace${col?' for '+escapeHTML(collections[col]?.[1]||col):''}.</p></section>`

  tabHtml=`${submitCard}${cards}`
 }else if(pubState.subtab==='amendments'){
  const createFormHtml=ws&&ws.kind==='team'?`<section class="panel pad stack">
   <h2>Capture enacted amendment record</h2>
   <div class="two" style="margin:0">
    <label>Collection<select class="bm-select" id="ea-col">${codes.map(c=>`<option value="${c}" ${col===c?'selected':''}>${escapeHTML(collections[c][1])} (${edition[c]})</option>`).join('')}</select></label>
    <label>Linked amendment draft (optional)<select class="bm-select" id="ea-draft-id"><option value="">None (standalone legislative record)</option>${pubState.amendmentDrafts.map(d=>`<option value="${escapeHTML(d.id)}">${escapeHTML(d.name)} (${escapeHTML(d.status)})</option>`).join('')}</select></label>
   </div>
   <div class="two" style="margin:0">
    <label>Target edition date<input type="date" class="bm-input" id="ea-target-date" value="${new Date().toISOString().slice(0,10)}"></label>
    <label>Approval date<input type="date" class="bm-input" id="ea-approval-date" value="${new Date().toISOString().slice(0,10)}"></label>
   </div>
   <div class="two" style="margin:0">
    <label>Effective date<input type="date" class="bm-input" id="ea-effective-date" value="${new Date().toISOString().slice(0,10)}"></label>
    <label>Enacting authority<input class="bm-input" id="ea-authority" placeholder="e.g. Annual Town Meeting Art. 12"></label>
   </div>
   <div class="two" style="margin:0">
    <label>Vote record<input class="bm-input" id="ea-vote" placeholder="e.g. Adopted 142–18"></label>
    <label>Certified record reference<input class="bm-input" id="ea-evidence" placeholder="Town Clerk certified vote record"></label>
   </div>
   <div class="stack" id="ea-provisions-list">
    <div class="row between"><b>Adopted provisions</b><button type="button" class="btn" id="ea-add-prov">+ Add provision</button></div>
    ${pubState.draftProvisions.map((p,idx)=>`<div class="panel pad stack ea-prov-row" style="background:var(--surface-subtle)">
     <div class="two" style="margin:0">
      <label>Provision number<input class="bm-input ea-prov-num" data-idx="${idx}" value="${escapeHTML(p.provisionNum)}" placeholder="e.g. 4-1-1"></label>
      <label>Target block ID (optional)<input class="bm-input ea-prov-bid" data-idx="${idx}" value="${escapeHTML(p.targetBlockId)}" placeholder="e.g. 4-1-1"></label>
     </div>
     <label>Adopted wording<textarea class="bm-textarea ea-prov-text" data-idx="${idx}" rows="2" placeholder="Exact adopted legislative text">${escapeHTML(p.text)}</textarea></label>
    </div>`).join('')}
   </div>
   <div class="row"><button type="button" class="btn primary" id="ea-create-btn">Record enacted amendment</button></div>
  </section>`:''

  const eaCards=filteredEas.length?filteredEas.map(raw=>{
   const detail=pubState.enactedDetails[raw.id]||null
   const ea=detail?.enactedAmendment||raw
   const c=ea.collectionCode
   const canCertify=canMemberCapability(ws,'certify_amendment',c)
   const canPublish=canMemberCapability(ws,'publish_amendment',c)
   const isFuture=ea.effectiveDate&&ea.effectiveDate>new Date().toISOString().slice(0,10)
   return `<section class="panel pad stack" data-ea-id="${escapeHTML(ea.id)}">
    <div class="row between" style="flex-wrap:wrap;gap:8px">
     <div><h3>${escapeHTML(ea.enactingAuthority||'Enacted amendment')} · ${escapeHTML(collections[c]?.[1]||c)}</h3>
     <small class="muted">Target edition ${escapeHTML(ea.targetEditionDate)} · Approved ${escapeHTML(ea.approvalDate||'pending')} · Effective ${escapeHTML(ea.effectiveDate||'pending')}${isFuture?' (will publish as Adopted — effective '+escapeHTML(ea.effectiveDate)+')':''}</small></div>
     <span class="tag ${pubStatusTagClass(ea.certificationStatus)}">${escapeHTML((ea.certificationStatus||'').replace(/_/g,' '))}</span>
    </div>
    ${ea.voteRecord?`<small>Vote record: ${escapeHTML(ea.voteRecord)}</small>`:''}
    ${ea.hasDiscrepancy?'<div class="note" role="alert" style="background:var(--pending-bg);color:var(--pending-ink)"><b>Discrepancy detected</b> — reconcile adopted wording against the linked draft and current law before certifying.</div>':''}
    ${renderEnactedComparisonHtml(ea,detail)}
    <div class="row" style="flex-wrap:wrap">
     ${['draft_reconciliation','discrepancy_blocked','reconciled'].includes(ea.certificationStatus)?`<button type="button" class="btn ea-reconcile-btn" data-ea-id="${escapeHTML(ea.id)}">Reconcile against draft &amp; current law</button>`:''}
     ${ea.certificationStatus==='reconciled'&&!ea.hasDiscrepancy&&canCertify?`<input class="bm-input ea-cert-note" data-ea-id="${escapeHTML(ea.id)}" placeholder="Private certification note (optional)" style="max-width:280px"><button type="button" class="btn primary ea-certify-btn" data-ea-id="${escapeHTML(ea.id)}">Certify enacted amendment</button>`:''}
     ${ea.certificationStatus==='certified'&&canPublish?`<button type="button" class="btn primary pub-open-confirm" data-target-type="amendment" data-id="${escapeHTML(ea.id)}">Publish enacted edition…</button>`:''}
    </div>
   </section>`
  }).join(''):'<section class="panel pad"><p class="muted">No enacted amendments recorded in this workspace.</p></section>'

  tabHtml=`${createFormHtml}${eaCards}`
 }else{
  const jobsHtml=filteredJobs.length?filteredJobs.map(job=>`<section class="panel pad stack">
   <div class="row between" style="flex-wrap:wrap;gap:8px">
    <div><b>${escapeHTML(job.targetType==='amendment'?'Enacted amendment publication':'Structure revision publication')} · ${escapeHTML(collections[job.collectionCode]?.[1]||job.collectionCode)}</b>
    <small class="muted">${escapeHTML(job.actorLabel)} · ${new Date(job.createdAt).toLocaleString()}${job.releaseRef?' · '+escapeHTML(job.releaseRef):''}</small></div>
    <span class="tag ${pubStatusTagClass(job.status)}">${escapeHTML(job.status)}</span>
   </div>
   ${renderPubJobStepper(job)}
   ${job.status==='failed'?`<p role="alert" style="color:var(--danger-ink)">${escapeHTML(job.errorMessage||'Publication failed.')}</p><div class="row"><button type="button" class="btn primary pub-retry-job" data-job-id="${escapeHTML(job.id)}">Retry publication</button></div>`:''}
   ${job.status==='verified'?`<div class="row"><a class="btn" href="${escapeHTML(pubVerifiedLinkForJob(job))}">View verified public page →</a></div>`:''}
  </section>`).join(''):'<section class="panel pad"><p class="muted">No publication jobs recorded yet.</p></section>'

  const flagsHtml=`<section class="panel pad stack">
   <h2>Passage Verification Flags</h2>
   ${filteredFlags.length?filteredFlags.map(f=>`<div class="diff row between" style="flex-wrap:wrap;gap:8px">
    <div><b>${escapeHTML(collections[f.collectionCode]?.[1]||f.collectionCode)}${f.provisionNum?' · § '+escapeHTML(f.provisionNum):''}</b>
    <small class="muted">${escapeHTML(f.triggerType)} · ${escapeHTML(f.reason)}</small></div>
    <div class="row"><span class="tag ${f.status==='flagged'?'amber':'green'}">${escapeHTML(f.status)}</span>
    ${f.status==='flagged'&&(canMemberCapability(ws,'review',f.collectionCode)||canMemberCapability(ws,'approval',f.collectionCode))?`<button type="button" class="btn pub-reverify-flag" data-flag-id="${escapeHTML(f.id)}">Mark reverified</button>`:''}</div>
   </div>`).join(''):'<p class="muted">No verification flags recorded.</p>'}
  </section>`

  tabHtml=`${jobsHtml}${flagsHtml}`
 }

 view.innerHTML=`<div class="auth-wrap pub-wrap stack">
  <div class="row between" style="flex-wrap:wrap;gap:12px">
   <div><h1>Review &amp; Publication</h1><p class="muted">Approve structural revisions, reconcile enacted amendments, and publish to the public code.</p></div>
   <div class="row"><a class="btn" href="#drafts">Drafts</a><a class="btn" href="#structure">Structure editor</a></div>
  </div>
  <section class="panel pad stack">
   <div class="two" style="margin:0">
    <label>Workspace<select class="bm-select" id="pub-ws-select">${workspaces.map(w=>`<option value="${escapeHTML(w.id)}" ${ws&&w.id===ws.id?'selected':''}>${escapeHTML(w.name)} (${escapeHTML(w.kind)} · ${escapeHTML(w.role)})</option>`).join('')}</select></label>
    <div><span class="muted" style="display:block;margin-bottom:6px">Public release channel</span><span class="tag ${cap.configured?'green':'amber'}">${escapeHTML(cap.configured?('Ready ('+cap.mode+')'):(cap.reason||'Release channel unavailable'))}</span></div>
   </div>
   <div class="cases" role="group" aria-label="Filter by collection">
    <button type="button" class="btn pub-col-btn" aria-pressed="${col===''}" data-col="">All collections</button>
    ${codes.map(c=>`<button type="button" class="btn pub-col-btn" aria-pressed="${col===c}" data-col="${c}">${escapeHTML(collections[c][1])}</button>`).join('')}
   </div>
  </section>
  <div class="pub-tabs cases" role="tablist">
   <button type="button" class="btn" role="tab" aria-selected="${pubState.subtab==='structure'}" aria-pressed="${pubState.subtab==='structure'}" data-pub-tab="structure">Structure queue (${filteredSubs.length})</button>
   <button type="button" class="btn" role="tab" aria-selected="${pubState.subtab==='amendments'}" aria-pressed="${pubState.subtab==='amendments'}" data-pub-tab="amendments">Enacted amendments (${filteredEas.length})</button>
   <button type="button" class="btn" role="tab" aria-selected="${pubState.subtab==='jobs'}" aria-pressed="${pubState.subtab==='jobs'}" data-pub-tab="jobs">Publication jobs &amp; flags (${filteredJobs.length})</button>
  </div>
  ${feedbackHtml}
  ${activeJobHtml}
  ${confirmHtml}
  ${tabHtml}
 </div>`

 // Bind events
 $('#pub-ws-select').onchange=e=>{
  pubState.workspaceId=e.target.value
  pubState.confirmTarget=null
  pubState.feedback=null
  publishView()
 }
 view.querySelectorAll('.pub-col-btn').forEach(btn=>{
  btn.onclick=()=>{pubState.collectionFilter=btn.dataset.col;renderPublishContent()}
 })
 view.querySelectorAll('[data-pub-tab]').forEach(btn=>{
  btn.onclick=()=>{pubState.subtab=btn.dataset.pubTab;pubState.confirmTarget=null;renderPublishContent()}
 })

 if($('#pub-confirm-check')){
  $('#pub-confirm-check').onchange=e=>{$('#pub-confirm-go').disabled=!e.target.checked}
  $('#pub-confirm-cancel').onclick=()=>{pubState.confirmTarget=null;renderPublishContent()}
  $('#pub-confirm-go').onclick=async()=>{
   const target=pubState.confirmTarget
   if(!target||!ws)return
   $('#pub-confirm-go').disabled=true
   try{
    const body={
     workspaceId:ws.id,
     targetType:target.targetType,
     confirmed:true,
     idempotencyKey:newIdempotencyKey(),
    }
    if(target.targetType==='structure')body.submissionId=target.id
    else body.enactedAmendmentId=target.id
    const res=await apiRequest('/api/publications',{method:'POST',body})
    pubState.confirmTarget=null
    pubState.activeJobId=res.job?.id||null
    pubState.feedback={kind:'ok',text:'Publication initiated: '+(res.job?.status||'queued')}
    await publishView()
   }catch(err){
    pubState.feedback={kind:'err',text:err.message||'Publication failed'}
    renderPublishContent()
   }
  }
 }

 view.querySelectorAll('.pub-open-confirm').forEach(btn=>{
  btn.onclick=()=>{
   const targetType=btn.dataset.targetType,id=btn.dataset.id
   if(targetType==='structure'){
    const s=pubState.submissions.find(x=>x.id===id)
    if(!s)return
    pubState.confirmTarget={targetType:'structure',id,collectionCode:s.collectionCode,editionDate:s.editionDate||edition[s.collectionCode],title:s.documentTitle||(collections[s.collectionCode][1]+' structure revision'),note:s.proposedNote}
   }else{
    const ea=pubState.enactedAmendments.find(x=>x.id===id)
    if(!ea)return
    pubState.confirmTarget={targetType:'amendment',id,collectionCode:ea.collectionCode,editionDate:ea.targetEditionDate,title:ea.enactingAuthority||'Enacted amendment',note:ea.voteRecord||''}
   }
   renderPublishContent()
   $('#pub-confirm-panel')?.scrollIntoView({behavior:'smooth',block:'nearest'})
  }
 })

 view.querySelectorAll('.pub-load-sub-detail').forEach(btn=>{
  btn.onclick=async()=>{
   btn.disabled=true
   try{
    pubState.submissionDetails[btn.dataset.subId]=await apiRequest('/api/submissions/'+encodeURIComponent(btn.dataset.subId))
    renderPublishContent()
   }catch(err){
    pubState.feedback={kind:'err',text:err.message||'Could not load submission comparison'}
    renderPublishContent()
   }
  }
 })

 if($('#pub-sub-create')){
  $('#pub-sub-create').onclick=async()=>{
   const docId=$('#pub-sub-doc').value
   const proposedNote=($('#pub-sub-note').value||'').trim()
   if(!proposedNote){pubState.feedback={kind:'err',text:'Public editorial note is required.'};renderPublishContent();return}
   try{
    const docDetail=await apiRequest('/api/documents/'+encodeURIComponent(docId))
    const revId=docDetail.currentRevision?.id||docDetail.document.currentRevisionId
    await apiRequest('/api/submissions',{
     method:'POST',
     body:{workspaceId:ws.id,documentId:docId,revisionId:revId,proposedNote,idempotencyKey:newIdempotencyKey()},
    })
    pubState.feedback={kind:'ok',text:'Submitted draft for workspace review.'}
    await publishView()
   }catch(err){
    pubState.feedback={kind:'err',text:err.message||'Could not submit draft'}
    renderPublishContent()
   }
  }
 }

 view.querySelectorAll('.pub-approve-btn').forEach(btn=>{
  btn.onclick=async()=>{
   const id=btn.dataset.subId
   const s=pubState.submissions.find(x=>x.id===id)
   const noteEl=view.querySelector(`.pub-decision-note[data-sub-id="${id}"]`)
   if(!s)return
   btn.disabled=true
   try{
    await apiRequest('/api/submissions/'+encodeURIComponent(id)+'/approve',{
     method:'POST',
     body:{expectedDigest:s.submissionDigest,decisionNote:(noteEl?.value||'').trim()},
    })
    pubState.feedback={kind:'ok',text:'Submission approved for publication.'}
    await publishView()
   }catch(err){
    pubState.feedback={kind:'err',text:err.message||'Could not approve submission'}
    renderPublishContent()
   }
  }
 })

 view.querySelectorAll('.pub-return-btn').forEach(btn=>{
  btn.onclick=async()=>{
   const id=btn.dataset.subId
   const noteEl=view.querySelector(`.pub-decision-note[data-sub-id="${id}"]`)
   const decisionNote=(noteEl?.value||'').trim()
   if(!decisionNote){
    pubState.feedback={kind:'err',text:'Enter a private return reason before returning for changes.'}
    renderPublishContent()
    return
   }
   btn.disabled=true
   try{
    await apiRequest('/api/submissions/'+encodeURIComponent(id)+'/return',{method:'POST',body:{decisionNote}})
    pubState.feedback={kind:'ok',text:'Submission returned to editor with private note.'}
    await publishView()
   }catch(err){
    pubState.feedback={kind:'err',text:err.message||'Could not return submission'}
    renderPublishContent()
   }
  }
 })

 view.querySelectorAll('.pub-retry-job').forEach(btn=>{
  btn.onclick=async()=>{
   btn.disabled=true
   try{
    const res=await apiRequest('/api/publications/'+encodeURIComponent(btn.dataset.jobId)+'/retry',{method:'POST',body:{}})
    pubState.activeJobId=res.job?.id||btn.dataset.jobId
    pubState.feedback={kind:'ok',text:'Retried publication: '+(res.job?.status||'queued')}
    await publishView()
   }catch(err){
    pubState.feedback={kind:'err',text:err.message||'Retry failed'}
    renderPublishContent()
   }
  }
 })

 view.querySelectorAll('.pub-reverify-flag').forEach(btn=>{
  btn.onclick=async()=>{
   btn.disabled=true
   try{
    await apiRequest('/api/verification-flags/'+encodeURIComponent(btn.dataset.flagId)+'/reverify',{method:'POST',body:{}})
    pubState.feedback={kind:'ok',text:'Passage marked reverified.'}
    await publishView()
   }catch(err){
    pubState.feedback={kind:'err',text:err.message||'Could not reverify passage'}
    renderPublishContent()
   }
  }
 })

 // Enacted amendments bindings
 if($('#ea-add-prov')){
  const syncRows=()=>{
   view.querySelectorAll('.ea-prov-num').forEach(el=>{pubState.draftProvisions[+el.dataset.idx].provisionNum=el.value})
   view.querySelectorAll('.ea-prov-bid').forEach(el=>{pubState.draftProvisions[+el.dataset.idx].targetBlockId=el.value})
   view.querySelectorAll('.ea-prov-text').forEach(el=>{pubState.draftProvisions[+el.dataset.idx].text=el.value})
  }
  $('#ea-add-prov').onclick=()=>{
   syncRows()
   pubState.draftProvisions.push({provisionNum:'',targetBlockId:'',text:''})
   renderPublishContent()
  }
  $('#ea-create-btn').onclick=async()=>{
   syncRows()
   const c=$('#ea-col').value
   const draftId=$('#ea-draft-id').value||null
   const targetEditionDate=$('#ea-target-date').value
   const approvalDate=$('#ea-approval-date').value||null
   const effectiveDate=$('#ea-effective-date').value||null
   const enactingAuthority=($('#ea-authority').value||'').trim()
   const voteRecord=($('#ea-vote').value||'').trim()
   const evRef=($('#ea-evidence').value||'').trim()
   const adoptedProvisions=pubState.draftProvisions.filter(p=>p.text.trim()).map(p=>({
    provisionNum:p.provisionNum.trim()||null,
    targetBlockId:p.targetBlockId.trim()||null,
    text:p.text.trim(),
   }))
   if(!targetEditionDate||!enactingAuthority||!adoptedProvisions.length){
    pubState.feedback={kind:'err',text:'Target edition date, enacting authority, and at least one adopted provision are required.'}
    renderPublishContent()
    return
   }
   try{
    await apiRequest('/api/enacted-amendments',{
     method:'POST',
     body:{
      workspaceId:ws.id,
      collectionCode:c,
      baseSourceEditionId:sourceEditionIdFor(c),
      draftId,
      targetEditionDate,
      approvalDate,
      effectiveDate,
      enactingAuthority,
      voteRecord,
      sourceEvidence:{reference:evRef||'Municipal legislative record'},
      adoptedProvisions,
      idempotencyKey:newIdempotencyKey(),
     },
    })
    pubState.draftProvisions=[{provisionNum:'',targetBlockId:'',text:''}]
    pubState.feedback={kind:'ok',text:'Enacted amendment recorded.'}
    await publishView()
   }catch(err){
    pubState.feedback={kind:'err',text:err.message||'Could not record enacted amendment'}
    renderPublishContent()
   }
  }
 }

 view.querySelectorAll('.ea-reconcile-btn').forEach(btn=>{
  btn.onclick=async()=>{
   btn.disabled=true
   try{
    const res=await apiRequest('/api/enacted-amendments/'+encodeURIComponent(btn.dataset.eaId)+'/reconcile',{method:'POST',body:{useCurrentRevision:true}})
    pubState.enactedDetails[btn.dataset.eaId]=res
    pubState.feedback={kind:'ok',text:'Reconciliation completed.'}
    await publishView()
   }catch(err){
    pubState.feedback={kind:'err',text:err.message||'Reconciliation failed'}
    renderPublishContent()
   }
  }
 })

 view.querySelectorAll('.ea-certify-btn').forEach(btn=>{
  btn.onclick=async()=>{
   const id=btn.dataset.eaId
   const noteEl=view.querySelector(`.ea-cert-note[data-ea-id="${id}"]`)
   btn.disabled=true
   try{
    const res=await apiRequest('/api/enacted-amendments/'+encodeURIComponent(id)+'/certify',{
     method:'POST',
     body:{certificationNote:(noteEl?.value||'').trim()},
    })
    pubState.enactedDetails[id]={...(pubState.enactedDetails[id]||{}),enactedAmendment:res.enactedAmendment||res}
    pubState.feedback={kind:'ok',text:'Enacted amendment certified for publication.'}
    await publishView()
   }catch(err){
    pubState.feedback={kind:'err',text:err.message||'Certification failed'}
    renderPublishContent()
   }
  }
 })

 if(hasInflight){
  pubState.pollTimer=setTimeout(async()=>{
   if(!location.hash.startsWith('#publish')||!isSignedIn())return
   try{
    const jobRes=await apiRequest('/api/publications?workspaceId='+encodeURIComponent(ws.id))
    pubState.jobs=Array.isArray(jobRes?.jobs)?jobRes.jobs:[]
    renderPublishContent()
   }catch{}
  },500)
 }
}