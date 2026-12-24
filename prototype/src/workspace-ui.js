// Workspace switching, invitations, RBAC management, audit log, and platform user admin (#4).
const ALL_CAPS=['structural_editing','amendment_drafting','submit','review','approval','certify_amendment','public_release','publish_amendment','admin']
const COL_CAPS=['structural_editing','amendment_drafting','submit','review','approval','certify_amendment','public_release','publish_amendment']
const ALL_ROLES=['owner','editor','reviewer','reader']

async function renderWorkspaceSection(container){
 if(!container||!isSignedIn())return
 const workspaces=authState.workspaces||[]
 const selectedWs=activeWorkspaceObj()
 const teamWorkspaces=workspaces.filter(w=>w.kind==='team')

 container.innerHTML=`<section class="panel pad stack">
  <div class="row between"><h2>Workspaces</h2><span class="tag">${workspaces.length} accessible</span></div>
  <div class="two" style="margin:0">
   <label>Active workspace<select class="bm-select" id="ws-active-select">
    ${workspaces.map(w=>`<option value="${escapeHTML(w.id)}" ${selectedWs&&w.id===selectedWs.id?'selected':''}>${escapeHTML(w.name)} (${escapeHTML(w.kind)} · ${escapeHTML(w.role)})</option>`).join('')}
   </select></label>
   <div class="row" style="align-items:end;gap:8px">
    <input class="bm-input" id="ws-create-name" placeholder="New team workspace name" maxlength="120" aria-label="New team workspace name">
    <button type="button" class="btn primary" id="ws-create-btn">Create team workspace</button>
   </div>
  </div>
  <div id="ws-action-status" role="status" class="muted"></div>
 </section>
 <div id="ws-detail" class="stack"></div>`

 $('#ws-active-select').onchange=async e=>{
  const id=e.target.value||null
  authState.activeWorkspaceId=id
  renderAccountHeader()
  schedulePreferencesSave({activeWorkspaceId:id})
  try{
   await apiRequest('/api/preferences',{method:'PUT',body:{
    ...(authState.preferences||{}),
    lastScrollY:Math.max(0,Math.round(authState.preferences?.lastScrollY||0)),
    uiPreferences:{...(authState.preferences?.uiPreferences||{}),openCodes:[...openCodes]},
    activeWorkspaceId:id,
   }})
  }catch{}
  await renderWorkspaceDetail($('#ws-detail'),activeWorkspaceObj())
 }

 $('#ws-create-btn').onclick=async()=>{
  const name=$('#ws-create-name').value.trim()
  const status=$('#ws-action-status')
  status.textContent=''
  if(!name){status.textContent='Workspace name is required.';return}
  try{
   const res=await apiRequest('/api/workspaces',{method:'POST',body:{name}})
   const newWsId=res.workspace.id
   authState.activeWorkspaceId=newWsId
   clearTimeout(syncState.prefTimer)
   try{
    const saved=await apiRequest('/api/preferences',{method:'PUT',body:{
     ...(authState.preferences||{}),
     lastScrollY:Math.max(0,Math.round(authState.preferences?.lastScrollY||0)),
     uiPreferences:{...(authState.preferences?.uiPreferences||{}),openCodes:[...openCodes]},
     activeWorkspaceId:newWsId,
    }})
    authState.preferences=saved
   }catch{}
   await refreshSessionInfo()
   if(authState.workspaces.some(w=>w.id===newWsId))authState.activeWorkspaceId=newWsId
   renderAccountHeader()
   await renderWorkspaceSection(container)
  }catch(err){
   status.textContent=err.message||'Could not create workspace'
  }
 }

 await renderWorkspaceDetail($('#ws-detail'),selectedWs)
}

async function renderWorkspaceDetail(detailBox,ws){
 if(!detailBox||!detailBox.isConnected)return
 const seq=String((+(detailBox.dataset.renderSeq||0))+1)
 detailBox.dataset.renderSeq=seq
 if(!ws){detailBox.innerHTML='';return}
 const isAdmin=Boolean(ws.effectiveCapabilities?.admin)
 const isTeam=ws.kind==='team'

 detailBox.innerHTML=`<section class="panel pad stack">
  <div class="row between">
   <div><h3>${escapeHTML(ws.name)}</h3><small class="muted">${escapeHTML(ws.kind)} workspace · Your role: ${escapeHTML(ws.role)}</small></div>
   <div class="row"><a class="btn" href="#drafts">View workspace drafts</a></div>
  </div>
  <div id="ws-members-wrap" class="stack"><p class="muted">Loading members…</p></div>
  ${isTeam&&isAdmin?`<div id="ws-policy-wrap" class="stack"></div><div id="ws-invite-wrap" class="stack"></div><div id="ws-audit-wrap" class="stack"></div>`:''}
 </section>`

 let members=[]
 try{
  const mRes=await apiRequest('/api/workspaces/'+encodeURIComponent(ws.id)+'/members')
  members=mRes.members||[]
 }catch(err){
  if(!detailBox.isConnected||detailBox.dataset.renderSeq!==seq)return
  const mWrap=detailBox.querySelector('#ws-members-wrap')
  if(mWrap)mWrap.innerHTML=`<p role="alert">${escapeHTML(err.message||'Could not load members')}</p>`
  return
 }
 if(!detailBox.isConnected||detailBox.dataset.renderSeq!==seq)return

 const membersEl=detailBox.querySelector('#ws-members-wrap')
 if(!membersEl)return
 membersEl.innerHTML=`<h4>Members (${members.length})</h4>
  <div id="ws-member-err" role="alert" class="muted"></div>
  ${members.map(m=>{
   const capsList=ALL_CAPS.filter(c=>m.effectiveCapabilities?.[c]).join(', ')||'none'
   return `<div class="line between" style="padding:12px 0;flex-wrap:wrap">
    <div><b>${escapeHTML(m.displayName)}</b> <small class="muted">${escapeHTML(m.email)} · ${escapeHTML(m.status)}</small>
    <small class="muted">Capabilities: ${escapeHTML(capsList)}</small></div>
    ${isTeam&&isAdmin?`<div class="row" style="flex-wrap:wrap">
     <select class="bm-select ws-member-role" data-user-id="${escapeHTML(m.userId)}" aria-label="Role for ${escapeHTML(m.displayName)}" style="width:auto">
      ${ALL_ROLES.map(r=>`<option value="${r}" ${m.role===r?'selected':''}>${r}</option>`).join('')}
     </select>
     <button type="button" class="btn ws-edit-caps" data-user-id="${escapeHTML(m.userId)}">Capabilities</button>
     <button type="button" class="btn ws-remove-member" data-user-id="${escapeHTML(m.userId)}">Remove</button>
    </div>`:`<span class="tag">${escapeHTML(m.role)}</span>`}
   </div>
   ${isTeam&&isAdmin?`<div class="ws-caps-box panel pad stack" id="caps-${escapeHTML(m.userId)}" hidden style="background:var(--surface-subtle)">
    <small>Capability overrides for ${escapeHTML(m.displayName)} (checked = enabled)</small>
    <div class="row" style="flex-wrap:wrap;gap:12px">${ALL_CAPS.map(cap=>`<label class="row" style="gap:6px"><input type="checkbox" class="ws-top-cap" value="${cap}" ${m.effectiveCapabilities?.[cap]?'checked':''}><span>${cap}</span></label>`).join('')}</div>
    <details><summary>Per-collection capability overrides (g, p, h, z)</summary>
     <div class="ws-policy-grid stack" style="margin-top:10px">${codes.map(col=>{
      const colOverrides=m.capabilities?.collections?.[col]||{}
      return `<div class="diff"><b>${escapeHTML(collections[col][1])} (${col})</b>
       <div class="ws-col-caps-grid">${COL_CAPS.map(cap=>{
        const cur=Object.prototype.hasOwnProperty.call(colOverrides,cap)?String(Boolean(colOverrides[cap])):''
        return `<label>${cap}<select class="bm-select ws-col-cap" data-col="${col}" data-cap="${cap}">
         <option value="" ${cur===''?'selected':''}>Inherit</option>
         <option value="true" ${cur==='true'?'selected':''}>Allow</option>
         <option value="false" ${cur==='false'?'selected':''}>Deny</option>
        </select></label>`
       }).join('')}</div></div>`
     }).join('')}</div>
    </details>
    <div class="row"><button type="button" class="btn primary ws-save-caps" data-user-id="${escapeHTML(m.userId)}">Save capabilities</button></div>
   </div>`:''}`
  }).join('')}`

 membersEl.querySelectorAll('.ws-member-role').forEach(sel=>{
  sel.onchange=async()=>{
   const errEl=$('#ws-member-err')
   errEl.textContent=''
   try{
    await apiRequest('/api/workspaces/'+encodeURIComponent(ws.id)+'/members/'+encodeURIComponent(sel.dataset.userId),{
     method:'PATCH',
     body:{role:sel.value},
    })
    await refreshSessionInfo()
    await renderWorkspaceDetail(detailBox,authState.workspaces.find(w=>w.id===ws.id)||ws)
   }catch(err){
    const msg=err.message||'Could not update role'
    await renderWorkspaceDetail(detailBox,ws)
    const errAfter=$('#ws-member-err')
    if(errAfter)errAfter.textContent=msg
   }
  }
 })

 membersEl.querySelectorAll('.ws-edit-caps').forEach(btn=>{
  btn.onclick=()=>{
   const box=document.getElementById('caps-'+btn.dataset.userId)
   if(box)box.hidden=!box.hidden
  }
 })

 membersEl.querySelectorAll('.ws-save-caps').forEach(btn=>{
  btn.onclick=async()=>{
   const uid=btn.dataset.userId
   const box=document.getElementById('caps-'+uid)
   const member=members.find(m=>m.userId===uid)
   if(!box||!member)return
   const caps={}
   box.querySelectorAll('.ws-top-cap').forEach(cb=>{caps[cb.value]=cb.checked})
   const existingCols=member.capabilities?.collections||{}
   const nextCols={}
   for(const [k,v] of Object.entries(existingCols)){
    if(v&&typeof v==='object')nextCols[k]={...v}
   }
   box.querySelectorAll('.ws-col-cap').forEach(sel=>{
    const col=sel.dataset.col,cap=sel.dataset.cap,val=sel.value
    if(!nextCols[col])nextCols[col]={}
    if(val==='')delete nextCols[col][cap]
    else nextCols[col][cap]=(val==='true')
   })
   for(const col of Object.keys(nextCols)){
    if(!Object.keys(nextCols[col]).length)delete nextCols[col]
   }
   if(Object.keys(nextCols).length)caps.collections=nextCols
   const errEl=$('#ws-member-err')
   errEl.textContent=''
   try{
    await apiRequest('/api/workspaces/'+encodeURIComponent(ws.id)+'/members/'+encodeURIComponent(uid),{
     method:'PATCH',
     body:{role:member.role,capabilities:caps},
    })
    await refreshSessionInfo()
    await renderWorkspaceDetail(detailBox,authState.workspaces.find(w=>w.id===ws.id)||ws)
   }catch(err){
    errEl.textContent=err.message||'Could not update capabilities'
   }
  }
 })

 membersEl.querySelectorAll('.ws-remove-member').forEach(btn=>{
  btn.onclick=async()=>{
   const errEl=$('#ws-member-err')
   errEl.textContent=''
   try{
    await apiRequest('/api/workspaces/'+encodeURIComponent(ws.id)+'/members/'+encodeURIComponent(btn.dataset.userId),{method:'DELETE'})
    await refreshSessionInfo()
    await renderWorkspaceDetail(detailBox,authState.workspaces.find(w=>w.id===ws.id)||ws)
   }catch(err){
    errEl.textContent=err.message||'Could not remove member'
   }
  }
 })

 if(isTeam&&isAdmin){
  await renderReleasePolicySection(ws,detailBox,seq)
  await renderInvitationsAndAudit(ws,detailBox,seq)
 }
}

async function renderReleasePolicySection(ws,detailBox,expectedSeq){
 const polWrap=detailBox?.querySelector('#ws-policy-wrap')
 if(!polWrap||!polWrap.isConnected)return
 let policy=ws.releasePolicy||{allowSelfApproval:false,requireSeparatePublisher:true,requireSeparateAmendmentCertifier:true,collections:{}}
 try{
  const res=await apiRequest('/api/workspaces/'+encodeURIComponent(ws.id)+'/policy')
  if(res?.releasePolicy)policy=res.releasePolicy
 }catch{}
 if(!polWrap.isConnected||(expectedSeq&&detailBox.dataset.renderSeq!==expectedSeq))return

 const cols=policy.collections||{}
 polWrap.innerHTML=`<hr><h4>Release &amp; Publication Policy</h4>
  <div class="row" style="flex-wrap:wrap;gap:14px">
   <label class="row" style="gap:6px"><input type="checkbox" id="pol-self-approve" ${policy.allowSelfApproval?'checked':''}><span>Allow self-approval</span></label>
   <label class="row" style="gap:6px"><input type="checkbox" id="pol-sep-pub" ${policy.requireSeparatePublisher!==false?'checked':''}><span>Require separate publisher</span></label>
   <label class="row" style="gap:6px"><input type="checkbox" id="pol-sep-cert" ${policy.requireSeparateAmendmentCertifier!==false?'checked':''}><span>Require separate amendment certifier</span></label>
  </div>
  <details><summary>Per-collection policy overrides (g, p, h, z)</summary>
   <div class="stack" style="margin-top:10px">${codes.map(c=>{
    const sub=cols[c]||{}
    const selVal=v=>v===undefined?'':String(Boolean(v))
    return `<div class="diff"><b>${escapeHTML(collections[c][1])} (${c})</b>
     <div class="ws-col-caps-grid">
      <label>Self-approval<select class="bm-select pol-col-bool" data-col="${c}" data-key="allowSelfApproval">
       <option value="" ${selVal(sub.allowSelfApproval)===''?'selected':''}>Inherit</option>
       <option value="false" ${selVal(sub.allowSelfApproval)==='false'?'selected':''}>Disallow</option>
       <option value="true" ${selVal(sub.allowSelfApproval)==='true'?'selected':''}>Allow</option>
      </select></label>
      <label>Separate publisher<select class="bm-select pol-col-bool" data-col="${c}" data-key="requireSeparatePublisher">
       <option value="" ${selVal(sub.requireSeparatePublisher)===''?'selected':''}>Inherit</option>
       <option value="true" ${selVal(sub.requireSeparatePublisher)==='true'?'selected':''}>Require</option>
       <option value="false" ${selVal(sub.requireSeparatePublisher)==='false'?'selected':''}>Not required</option>
      </select></label>
      <label>Separate certifier<select class="bm-select pol-col-bool" data-col="${c}" data-key="requireSeparateAmendmentCertifier">
       <option value="" ${selVal(sub.requireSeparateAmendmentCertifier)===''?'selected':''}>Inherit</option>
       <option value="true" ${selVal(sub.requireSeparateAmendmentCertifier)==='true'?'selected':''}>Require</option>
       <option value="false" ${selVal(sub.requireSeparateAmendmentCertifier)==='false'?'selected':''}>Not required</option>
      </select></label>
     </div>
    </div>`
   }).join('')}</div>
  </details>
  <div class="row"><button type="button" class="btn" id="ws-save-policy">Save release policy</button><span id="ws-policy-status" role="status" class="muted"></span></div>`

 const saveBtn=polWrap.querySelector('#ws-save-policy')
 if(saveBtn)saveBtn.onclick=async()=>{
  const nextCols={}
  for(const [k,v] of Object.entries(cols)){
   if(v&&typeof v==='object')nextCols[k]={...v}
  }
  polWrap.querySelectorAll('.pol-col-bool').forEach(sel=>{
   const col=sel.dataset.col,key=sel.dataset.key,val=sel.value
   if(!nextCols[col])nextCols[col]={}
   if(val==='')delete nextCols[col][key]
   else nextCols[col][key]=(val==='true')
  })
  for(const c of Object.keys(nextCols)){
   if(!Object.keys(nextCols[c]).length)delete nextCols[c]
  }
  const nextPolicy={
   allowSelfApproval:polWrap.querySelector('#pol-self-approve').checked,
   requireSeparatePublisher:polWrap.querySelector('#pol-sep-pub').checked,
   requireSeparateAmendmentCertifier:polWrap.querySelector('#pol-sep-cert').checked,
   collections:nextCols,
  }
  const stEl=polWrap.querySelector('#ws-policy-status')
  stEl.textContent=''
  try{
   await apiRequest('/api/workspaces/'+encodeURIComponent(ws.id)+'/policy',{method:'PATCH',body:{releasePolicy:nextPolicy}})
   await refreshSessionInfo()
   stEl.textContent='Policy saved.'
  }catch(err){
   stEl.textContent=err.message||'Could not save policy'
  }
 }
}

async function renderInvitationsAndAudit(ws,detailBox,expectedSeq=detailBox?.dataset?.renderSeq){
 const invWrap=detailBox?.querySelector('#ws-invite-wrap')
 const auditWrap=detailBox?.querySelector('#ws-audit-wrap')
 if(!invWrap||!auditWrap||!invWrap.isConnected)return

 let invitations=[]
 let events=[]
 try{
  const [iRes,aRes]=await Promise.all([
   apiRequest('/api/workspaces/'+encodeURIComponent(ws.id)+'/invitations'),
   apiRequest('/api/workspaces/'+encodeURIComponent(ws.id)+'/audit'),
  ])
  invitations=iRes.invitations||[]
  events=aRes.events||[]
 }catch{}
 if(!invWrap.isConnected||!auditWrap.isConnected||(expectedSeq&&detailBox.dataset.renderSeq!==expectedSeq))return

 const pendingInvites=invitations.filter(i=>!i.acceptedAt&&!i.revokedAt)
 invWrap.innerHTML=`<hr><h4>Invite member</h4>
  <div class="two" style="margin:0">
   <label>Email<input class="bm-input" id="inv-email" type="email" placeholder="staff@provincetown-ma.gov"></label>
   <label>Role<select class="bm-select" id="inv-role">${ALL_ROLES.map(r=>`<option value="${r}" ${r==='editor'?'selected':''}>${r}</option>`).join('')}</select></label>
  </div>
  <details><summary>Optional capability overrides</summary>
   <div class="row" style="flex-wrap:wrap;gap:12px;margin-top:8px" id="inv-caps">
    ${ALL_CAPS.map(cap=>`<label class="row" style="gap:6px"><input type="checkbox" value="${cap}"><span>${cap}</span></label>`).join('')}
   </div>
  </details>
  <div class="row"><button type="button" class="btn primary" id="inv-send">Create invitation link</button></div>
  <div id="inv-result" role="status" class="stack"></div>
  ${pendingInvites.length?`<h4>Pending invitations (${pendingInvites.length})</h4>`+pendingInvites.map(inv=>`<div class="line between" style="padding:8px 0">
   <div><b>${escapeHTML(inv.invitedEmail)}</b> <small class="muted">Role: ${escapeHTML(inv.role)} · Expires ${new Date(inv.expiresAt).toLocaleDateString()}</small></div>
   <button type="button" class="btn inv-revoke" data-invite-id="${escapeHTML(inv.id)}">Revoke</button>
  </div>`).join(''):'<small class="muted">No pending invitations.</small>'}`

 const sendBtn=invWrap.querySelector('#inv-send')
 if(sendBtn)sendBtn.onclick=async()=>{
  const email=invWrap.querySelector('#inv-email').value.trim()
  const role=invWrap.querySelector('#inv-role').value
  const resBox=invWrap.querySelector('#inv-result')
  resBox.innerHTML=''
  if(!email){resBox.textContent='Email is required.';return}
  const caps={}
  invWrap.querySelector('#inv-caps').querySelectorAll('input[type=checkbox]').forEach(cb=>{
   if(cb.checked)caps[cb.value]=true
  })
  try{
   const body={invitedEmail:email,role}
   if(Object.keys(caps).length)body.capabilities=caps
   const data=await apiRequest('/api/workspaces/'+encodeURIComponent(ws.id)+'/invitations',{method:'POST',body})
   const link=data.inviteUrl||((location.origin||'')+'/'+data.hashFragment)
   await renderInvitationsAndAudit(ws,detailBox)
   const newRes=detailBox.querySelector('#inv-result')
   if(newRes&&newRes.isConnected){
    newRes.innerHTML=`<div class="panel pad stack" style="background:var(--surface-subtle)">
     <b>Invitation link generated</b>
     <input class="bm-input" readonly value="${escapeHTML(link)}" id="inv-link-out" aria-label="Invitation link">
     <div class="row"><button type="button" class="btn" id="inv-copy">Copy link</button></div>
    </div>`
    const copyBtn=newRes.querySelector('#inv-copy')
    if(copyBtn)copyBtn.onclick=async()=>{
     try{await navigator.clipboard.writeText(link);copyBtn.textContent='Copied'}catch{newRes.querySelector('#inv-link-out')?.select()}
    }
   }
  }catch(err){
   resBox.textContent=err.message||'Could not create invitation'
  }
 }

 invWrap.querySelectorAll('.inv-revoke').forEach(btn=>{
  btn.onclick=async()=>{
   try{
    await apiRequest('/api/workspaces/'+encodeURIComponent(ws.id)+'/invitations/'+encodeURIComponent(btn.dataset.inviteId),{method:'DELETE'})
    await renderInvitationsAndAudit(ws,detailBox)
   }catch(err){
    $('#inv-result').textContent=err.message||'Could not revoke invitation'
   }
  }
 })

 auditWrap.innerHTML=`<hr><details><summary>Membership audit log (${events.length})</summary>
  <div class="stack" style="margin-top:10px">${events.length?events.map(ev=>`<div class="diff">
   <b>${escapeHTML(ev.action)}</b> · <small class="muted">${escapeHTML(ev.actorLabel)} · ${new Date(ev.createdAt).toLocaleString()}</small>
   <small class="muted">${escapeHTML(JSON.stringify(ev.metadata||{}))}</small>
  </div>`).join(''):'<small class="muted">No membership events recorded.</small>'}</div>
 </details>`
}

async function renderAdminUsersSection(container){
 if(!container||!isSignedIn()||!authState.user?.isPlatformAdmin)return
 container.innerHTML=`<section class="panel pad stack"><h2>Platform User Administration</h2><p class="muted">Loading users…</p></section>`
 let users=[]
 try{
  const res=await apiRequest('/api/admin/users')
  users=res.users||[]
 }catch(err){
  if(!container.isConnected)return
  container.innerHTML=`<section class="panel pad"><p role="alert">${escapeHTML(err.message||'Could not load platform users')}</p></section>`
  return
 }
 if(!container.isConnected)return

 const teamWs=(authState.workspaces||[]).filter(w=>w.kind==='team')
 container.innerHTML=`<section class="panel pad stack">
  <div class="row between"><h2>Platform User Administration</h2><span class="tag">${users.length} user(s)</span></div>
  <div class="two" style="margin:0">
   <label>Email<input class="bm-input" id="adm-email" type="email" placeholder="user@provincetown-ma.gov"></label>
   <label>Display name<input class="bm-input" id="adm-name" placeholder="Full Name"></label>
  </div>
  <div class="two" style="margin:0">
   <label>Initial team workspace (optional)<select class="bm-select" id="adm-ws"><option value="">Personal workspace only</option>${teamWs.map(w=>`<option value="${escapeHTML(w.id)}">${escapeHTML(w.name)}</option>`).join('')}</select></label>
   <label>Initial workspace role<select class="bm-select" id="adm-role">${ALL_ROLES.map(r=>`<option value="${r}" ${r==='editor'?'selected':''}>${r}</option>`).join('')}</select></label>
  </div>
  <label class="row" style="gap:8px"><input type="checkbox" id="adm-is-admin"><span>Platform Administrator</span></label>
  <div class="row"><button type="button" class="btn primary" id="adm-create-user">Create invited user</button></div>
  <div id="adm-link-out" role="status" class="stack"></div>
  <div id="adm-err" role="alert" class="muted"></div>
  <hr>
  <div class="stack">${users.map(u=>`<div class="line between" style="padding:10px 0;flex-wrap:wrap">
   <div><b>${escapeHTML(u.displayName)}</b> <small class="muted">${escapeHTML(u.email)} · ${escapeHTML(u.status)}${u.isPlatformAdmin?' · Platform Admin':''}</small></div>
   <div class="row" style="flex-wrap:wrap">
    <button type="button" class="btn adm-toggle-status" data-user-id="${escapeHTML(u.id)}" data-status="${u.status==='disabled'?'active':'disabled'}">${u.status==='disabled'?'Enable':'Disable'}</button>
    ${!u.isPlatformAdmin&&u.status==='active'?`<button type="button" class="btn adm-structure" data-user-id="${escapeHTML(u.id)}" data-grant="${!u.isStructureStaff}">${u.isStructureStaff?'Revoke':'Grant'} Structure access</button>`:''}
    <button type="button" class="btn adm-toggle-admin" data-user-id="${escapeHTML(u.id)}" data-admin="${u.isPlatformAdmin?'0':'1'}">${u.isPlatformAdmin?'Revoke admin':'Make admin'}</button>
    ${u.status!=='disabled'?`<button type="button" class="btn adm-recovery" data-user-id="${escapeHTML(u.id)}">Issue recovery/setup link</button>`:''}
   </div>
  </div>`).join('')}</div>
 </section>`

 $('#adm-create-user').onclick=async()=>{
  const email=$('#adm-email').value.trim()
  const displayName=$('#adm-name').value.trim()
  const workspaceId=$('#adm-ws').value||null
  const role=$('#adm-role').value
  const isPlatformAdmin=$('#adm-is-admin').checked
  const errEl=$('#adm-err')
  const outEl=$('#adm-link-out')
  errEl.textContent=''
  outEl.innerHTML=''
  if(!email||!displayName){errEl.textContent='Email and display name are required.';return}
  try{
   const res=await apiRequest('/api/admin/users',{method:'POST',body:{email,displayName,isPlatformAdmin,workspaceId,role}})
   const link=res.setupUrl||((location.origin||'')+'/'+res.hashFragment)
   await renderAdminUsersSection(container)
   const newOut=$('#adm-link-out')
   if(newOut)newOut.innerHTML=`<div class="panel pad stack" style="background:var(--surface-subtle)"><b>Account setup link for ${escapeHTML(email)}</b><input class="bm-input" readonly value="${escapeHTML(link)}" aria-label="Account setup link"></div>`
  }catch(err){
   errEl.textContent=err.message||'Could not create user'
  }
 }

 container.querySelectorAll('.adm-toggle-status').forEach(btn=>{
  btn.onclick=async()=>{
   const errEl=$('#adm-err')
   errEl.textContent=''
   try{
    await apiRequest('/api/admin/users/'+encodeURIComponent(btn.dataset.userId),{method:'PATCH',body:{status:btn.dataset.status}})
    await renderAdminUsersSection(container)
   }catch(err){
    errEl.textContent=err.message||'Could not update user status'
   }
  }
 })

 container.querySelectorAll('.adm-structure').forEach(btn=>{
  btn.onclick=async()=>{
   btn.disabled=true
   try{
    await apiRequest('/api/admin/users/'+encodeURIComponent(btn.dataset.userId),{
     method:'PATCH',body:{isStructureStaff:btn.dataset.grant==='true'}
    })
    await renderAdminUsersSection(container)
   }catch(err){
    btn.disabled=false
    $('#adm-err').textContent=err.message||'Could not change Structure access'
   }
  }
 })

 container.querySelectorAll('.adm-toggle-admin').forEach(btn=>{
  btn.onclick=async()=>{
   const errEl=$('#adm-err')
   errEl.textContent=''
   try{
    await apiRequest('/api/admin/users/'+encodeURIComponent(btn.dataset.userId),{method:'PATCH',body:{isPlatformAdmin:btn.dataset.admin==='1'}})
    await renderAdminUsersSection(container)
   }catch(err){
    errEl.textContent=err.message||'Could not update admin flag'
   }
  }
 })

 container.querySelectorAll('.adm-recovery').forEach(btn=>{
  btn.onclick=async()=>{
   const errEl=$('#adm-err')
   const outEl=$('#adm-link-out')
   errEl.textContent=''
   outEl.innerHTML=''
   try{
    const res=await apiRequest('/api/admin/users/'+encodeURIComponent(btn.dataset.userId)+'/recovery',{method:'POST'})
    const link=res.resetUrl||((location.origin||'')+'/'+res.hashFragment)
    outEl.innerHTML=`<div class="panel pad stack" style="background:var(--surface-subtle)"><b>${escapeHTML(res.purpose)} link</b><input class="bm-input" readonly value="${escapeHTML(link)}" aria-label="Recovery link"></div>`
   }catch(err){
    errEl.textContent=err.message||'Could not issue recovery link'
   }
  }
 })
}
