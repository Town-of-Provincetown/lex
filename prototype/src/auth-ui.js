// Authentication, account setup, recovery, OIDC, and account-switching hygiene (#3).
function activeWorkspaceObj(){
 return authState.workspaces.find(w=>w.id===authState.activeWorkspaceId)||authState.workspaces.find(w=>w.kind==='personal')||authState.workspaces[0]||null
}

function renderAccountHeader(){
 editorTab.hidden=!canUseStructure()
 document.body.classList.toggle('structure-staff',canUseStructure())
 const slot=$('#account-slot')
 if(!slot)return
 if(authState.staticMode){
  // Drafts made before sign-in existed stay in this browser until exported.
  $('#local-drafts').hidden=false
  return
 }
 if(!isSignedIn()||syncState.status==='expired-session'){
  slot.innerHTML=`<a class="wb-button" data-size="compact" href="#account" id="header-signin">Sign in</a>`
  return
 }
 const ws=activeWorkspaceObj()
 const wsBadge=ws?` · ${escapeHTML(ws.name)}`:''
 slot.innerHTML=`${canUseStructure()&&window.parent!==window?'<a class="wb-button" data-size="compact" href="#structure">Structure</a>':''}
  <a class="wb-button" data-size="compact" href="#post-review" id="header-post-review">POST Review</a>
  <a class="wb-button" data-size="compact" href="#publish" id="header-publish">Publish</a>
  <a class="wb-button" data-size="compact" href="#drafts" id="header-drafts">Drafts</a>
  <a class="wb-button" data-size="compact" href="#account" id="header-account">${escapeHTML(authState.user.displayName)}${wsBadge}</a>
  <button type="button" class="wb-button" data-size="compact" id="header-signout">Sign out</button>`
 const btn=$('#header-signout')
 if(btn)btn.onclick=()=>performLogout()
}

function clearClientPrivateState(prevUserId){
 authState.authenticated=false
 authState.user=null
 authState.csrfToken=null
 authState.workspaces=[]
 authState.activeWorkspaceId=null
 authState.preferences=null
 authState.pendingInviteToken=null
 resetInMemoryDraftsToPublic()
 if(typeof resetPostReviewState==='function')resetPostReviewState()
 if(typeof disconnectCollab==='function')disconnectCollab()
 if(prevUserId){
  clearAllUserPending(prevUserId)
  if(typeof clearUserCollabStorage==='function')clearUserCollabStorage(prevUserId)
 }
 renderAccountHeader()
}

async function applyAuthenticatedSession(data){
 const prevUserId=authState.user?.id||null
 const pendingUserId=syncState.pendingEntry?.boundUserId||null
 if(prevUserId&&data.user&&prevUserId!==data.user.id){
  resetInMemoryDraftsToPublic()
  if(typeof resetPostReviewState==='function')resetPostReviewState()
  if(typeof disconnectCollab==='function')disconnectCollab()
  clearAllUserPending(prevUserId)
  if(typeof clearUserCollabStorage==='function')clearUserCollabStorage(prevUserId)
 }else if(pendingUserId&&data.user&&pendingUserId!==data.user.id){
  resetInMemoryDraftsToPublic()
  if(typeof resetPostReviewState==='function')resetPostReviewState()
  if(typeof disconnectCollab==='function')disconnectCollab()
  clearAllUserPending(pendingUserId)
  if(typeof clearUserCollabStorage==='function')clearUserCollabStorage(pendingUserId)
 }
 authState.authenticated=true
 authState.user=data.user
 authState.csrfToken=data.csrfToken
 authState.workspaces=Array.isArray(data.workspaces)?data.workspaces:[]
 authState.activeWorkspaceId=data.activeWorkspaceId||authState.workspaces.find(w=>w.kind==='personal')?.id||authState.workspaces[0]?.id||null
 if(data.oidcEnabled!==undefined)authState.oidcEnabled=Boolean(data.oidcEnabled)
 if(syncState.status==='expired-session')syncState.status=syncState.document?'saved':'idle'
 await loadAndApplyPreferences()
 renderAccountHeader()
}

async function refreshSessionInfo(){
 if(authState.staticMode)return null
 try{
  const data=await apiRequest('/api/auth/session')
  authState.oidcEnabled=Boolean(data.oidcEnabled)
  if(data.authenticated&&data.user){
   await applyAuthenticatedSession(data)
  }else{
   const prev=authState.user?.id||null
   clearClientPrivateState(prev)
  }
  return data
 }catch(err){
  if(err.isNetworkError||err.status===404){
   authState.staticMode=true
  }
  renderAccountHeader()
  return null
 }
}

async function initAuthSession(){
 if(authState.initialized)return
 authState.initialized=true
 renderAccountHeader()
 if(authState.staticMode)return
 await refreshSessionInfo()
 const h=location.hash.slice(1)
 if(h==='account'||h==='drafts'||h==='import'||h==='publish'||h.startsWith('publish/')||h==='post-review'||h.startsWith('post-review/')||h==='structure'||h.startsWith('structure/')||h.startsWith('invite/')||h.startsWith('setup/')||h.startsWith('reset/')){
  render()
 }else if(isSignedIn()){
  renderResumeBanner()
 }
}

async function performLogout(opts={}){
 if(!opts.skipConfirm&&!confirmDiscardPending('sign out'))return false
 const prevUserId=authState.user?.id||null
 try{
  if(authState.csrfToken){
   await apiRequest('/api/auth/logout',{method:'POST'})
  }
 }catch{}
 clearClientPrivateState(prevUserId)
 location.hash='#account'
 render()
 return true
}

function renderResumeBanner(){
 const prefs=authState.preferences
 if(!isSignedIn()||!prefs||!prefs.lastHash)return
 const h=location.hash.slice(1)
 if(h&&h!=='library'&&h!=='account')return
 if(prefs.lastHash==='#'+h)return
 if($('#resume-banner'))return
 const colName=prefs.lastCollection?(collections[prefs.lastCollection]?.[1]||prefs.lastCollection):'Last reading position'
 const label=colName+(prefs.lastTopicSlug?' · '+prefs.lastTopicSlug.replace(/-/g,' '):'')
 const banner=document.createElement('div')
 banner.id='resume-banner'
 banner.className='wb-notice wb-row wb-between'
 banner.innerHTML=`<div><b>Resume reading</b><br><small class="wb-muted">${escapeHTML(label)}</small></div>
  <div class="wb-row"><button type="button" class="wb-button" data-kind="primary" id="resume-reading-btn">Resume position</button><button type="button" class="wb-button" id="dismiss-resume">Dismiss</button></div>`
 view.prepend(banner)
 $('#resume-reading-btn').onclick=()=>{
  const targetY=Number(prefs.lastScrollY)||0
  const targetBlock=prefs.lastCollection&&prefs.lastBlockId?(prefs.lastCollection+'/'+prefs.lastBlockId):''
  if(targetY>0)restore={y:targetY,block:targetBlock,hash:prefs.lastHash}
  location.hash=prefs.lastHash
 }
 $('#dismiss-resume').onclick=()=>banner.remove()
}

function setupTokenView(token){
 syncReader=null
 if(modal.open)modal.close()
 input.value=''
 if(authState.staticMode){
  view.innerHTML=`<div class="auth-wrap stack"><h1>Account setup</h1><div class="panel pad"><p class="muted">Account setup is unavailable in static offline mode.</p></div></div>`
  return
 }
 view.innerHTML=`<div class="auth-wrap stack">
  <h1>Complete account setup</h1>
  <section class="panel pad stack">
   <p class="muted">Set your display name and a password of at least 12 characters.</p>
   <label>Display name<input class="bm-input" id="setup-name" maxlength="200" required placeholder="Jane Doe"></label>
   <label>Password (minimum 12 characters)<input class="bm-input" id="setup-pass" type="password" minlength="12" autocomplete="new-password" required></label>
   <label>Confirm password<input class="bm-input" id="setup-pass2" type="password" minlength="12" autocomplete="new-password" required></label>
   <div class="row"><button type="button" class="btn primary" id="setup-submit">Activate account</button></div>
   <div id="setup-err" role="alert" class="muted"></div>
  </section>
 </div>`

 $('#setup-submit').onclick=async()=>{
  const displayName=$('#setup-name').value.trim()
  const password=$('#setup-pass').value
  const password2=$('#setup-pass2').value
  const errBox=$('#setup-err')
  errBox.textContent=''
  if(!displayName){errBox.textContent='Display name is required.';return}
  if(password.length<12){errBox.textContent='Password must be at least 12 characters.';return}
  if(password!==password2){errBox.textContent='Passwords do not match.';return}
  try{
   const res=await apiRequest('/api/auth/setup',{method:'POST',skipCsrf:true,body:{token,displayName,password}})
   await applyAuthenticatedSession(res)
   history.replaceState(null,'','#account')
   accountView()
  }catch(err){
   if(err.status===409){
    authState.pendingInviteToken=token
    errBox.innerHTML=`${escapeHTML(err.message)} <a class="link" href="#account">Sign in to continue →</a>`
   }else{
    errBox.textContent=err.message||'Setup failed'
   }
  }
 }
}

function resetTokenView(token){
 syncReader=null
 if(modal.open)modal.close()
 input.value=''
 if(authState.staticMode){
  view.innerHTML=`<div class="auth-wrap stack"><h1>Reset password</h1><div class="panel pad"><p class="muted">Password reset is unavailable in static offline mode.</p></div></div>`
  return
 }
 view.innerHTML=`<div class="auth-wrap stack">
  <h1>Choose a new password</h1>
  <section class="panel pad stack">
   <p class="muted">Enter a new password of at least 12 characters. All previous sessions will be signed out.</p>
   <label>New password (minimum 12 characters)<input class="bm-input" id="reset-pass" type="password" minlength="12" autocomplete="new-password" required></label>
   <label>Confirm new password<input class="bm-input" id="reset-pass2" type="password" minlength="12" autocomplete="new-password" required></label>
   <div class="row"><button type="button" class="btn primary" id="reset-submit">Update password</button></div>
   <div id="reset-err" role="alert" class="muted"></div>
  </section>
 </div>`

 $('#reset-submit').onclick=async()=>{
  const newPassword=$('#reset-pass').value
  const confirmPass=$('#reset-pass2').value
  const errBox=$('#reset-err')
  errBox.textContent=''
  if(newPassword.length<12){errBox.textContent='Password must be at least 12 characters.';return}
  if(newPassword!==confirmPass){errBox.textContent='Passwords do not match.';return}
  try{
   await apiRequest('/api/auth/recovery/confirm',{method:'POST',skipCsrf:true,body:{token,newPassword}})
   const prev=authState.user?.id||null
   clearClientPrivateState(prev)
   history.replaceState(null,'','#account')
   view.innerHTML=`<div class="auth-wrap stack"><h1>Password updated</h1>
    <div class="panel pad stack"><p class="muted">Your password has been updated and active sessions were revoked.</p>
    <div class="row"><button type="button" class="btn primary" id="reset-signin-btn">Go to sign-in</button></div></div></div>`
   $('#reset-signin-btn').onclick=()=>{
    location.hash='#account'
    accountView()
   }
  }catch(err){
   errBox.textContent=err.message||'Password reset failed'
  }
 }
}

function inviteTokenView(token){
 syncReader=null
 if(modal.open)modal.close()
 input.value=''
 authState.pendingInviteToken=token
 if(authState.staticMode){
  view.innerHTML=`<div class="auth-wrap stack"><h1>Workspace invitation</h1><div class="panel pad"><p class="muted">Invitations are unavailable in static offline mode.</p></div></div>`
  return
 }
 if(!isSignedIn()){
  view.innerHTML=`<div class="auth-wrap stack">
   <h1>Workspace invitation</h1>
   <section class="panel pad stack">
    <p class="muted">Sign in with the invited email address to accept this workspace invitation.</p>
    <div class="row">
     <a class="btn primary" href="#account">Sign in to accept</a>
     <a class="btn" href="#setup/${encodeURIComponent(token)}">New user? Set up account</a>
    </div>
   </section>
  </div>`
  return
 }
 view.innerHTML=`<div class="auth-wrap stack">
  <h1>Accept workspace invitation</h1>
  <section class="panel pad stack">
   <p class="muted">Signed in as <b>${escapeHTML(authState.user.email)}</b>. Accept this invitation to join the workspace.</p>
   <div class="row">
    <button type="button" class="btn primary" id="accept-invite-btn">Accept invitation</button>
    <a class="btn" href="#account">Cancel</a>
   </div>
   <div id="invite-err" role="alert" class="muted"></div>
  </section>
 </div>`

 $('#accept-invite-btn').onclick=async()=>{
  const errBox=$('#invite-err')
  errBox.textContent=''
  try{
   const res=await apiRequest('/api/invitations/accept',{method:'POST',body:{token}})
   authState.pendingInviteToken=null
   await refreshSessionInfo()
   history.replaceState(null,'','#account')
   accountView('Joined workspace '+escapeHTML(res.membership?.workspaceName||''))
  }catch(err){
   errBox.textContent=err.message||'Could not accept invitation'
  }
 }
}

async function accountView(notice=''){
 syncReader=null
 if(modal.open)modal.close()
 input.value=''
 if(authState.staticMode){
  view.innerHTML=`<div class="auth-wrap stack">
   <h1>Account &amp; Offline Mode</h1>
   <section class="panel pad stack">
    <p class="muted">You are viewing a static/offline build of Lex. Public reading, search, Review, and Rule Lab work locally. Structure requires staff sign-in on hosted Lex.</p>
    <div class="row"><a class="btn primary" href="#export-drafts">Export browser-local drafts</a></div>
   </section>
  </div>`
  return
 }

 if(!isSignedIn()||syncState.status==='expired-session'){
  const expiredNotice=syncState.status==='expired-session'?`<div class="panel pad" role="alert"><p class="muted">Your session expired. Sign in again to save your pending edits.</p></div>`:''
  const pendingNotice=authState.pendingInviteToken?`<div class="panel pad"><p class="muted">Sign in to accept your pending workspace invitation.</p></div>`:''
  view.innerHTML=`<div class="auth-wrap stack">
   <h1>Sign in to Lex</h1>
   ${expiredNotice}
   ${pendingNotice}
   <div class="two" style="margin:0">
    <section class="panel pad stack">
     <h2>Staff &amp; Member Sign-in</h2>
     <label>Email<input class="bm-input" id="login-email" type="email" autocomplete="email" placeholder="name@provincetown-ma.gov"></label>
     <label>Password<input class="bm-input" id="login-pass" type="password" autocomplete="current-password"></label>
     <div class="row">
      <button type="button" class="btn primary" id="login-submit">Sign in</button>
      ${authState.oidcEnabled?'<a class="btn" href="/api/auth/oidc/start" id="oidc-login">Sign in with SSO</a>':''}
     </div>
     <div id="login-err" role="alert" class="muted"></div>
    </section>
    <section class="panel pad stack">
     <h2>Password recovery</h2>
     <p class="muted">Request a single-use password reset link if you already have an active account.</p>
     <label>Account email<input class="bm-input" id="rec-email" type="email" autocomplete="email" placeholder="name@provincetown-ma.gov"></label>
     <div class="row"><button type="button" class="btn" id="rec-submit">Send recovery link</button></div>
     <div id="rec-status" role="status" class="muted"></div>
    </section>
   </div>
   <section class="panel pad row between">
    <div><b>Migrating from a static copy of Lex?</b><small class="muted">Export browser-local drafts before or after signing in.</small></div>
    <a class="btn" href="#export-drafts">Export local drafts</a>
   </section>
  </div>`

  const doLogin=async()=>{
   const email=$('#login-email').value.trim()
   const password=$('#login-pass').value
   const errBox=$('#login-err')
   errBox.textContent=''
   if(!email||!password){errBox.textContent='Email and password are required.';return}
   try{
    const hadExpired=syncState.status==='expired-session'
    const prevPending=syncState.pendingEntry
    const res=await apiRequest('/api/auth/login',{method:'POST',skipCsrf:true,body:{email,password}})
    await applyAuthenticatedSession(res)
    if(hadExpired&&prevPending){
     if(prevPending.boundUserId===authState.user.id){
      syncState.pendingEntry=prevPending
      syncState.status='offline'
      await flushAutosave({force:true})
     }else{
      if(prevPending.boundUserId)clearAllUserPending(prevPending.boundUserId)
      resetInMemoryDraftsToPublic()
     }
    }else if(hadExpired){
     syncState.status=syncState.document?'saved':'idle'
    }
    if(authState.pendingInviteToken){
     inviteTokenView(authState.pendingInviteToken)
     return
    }
    accountView('Signed in as '+escapeHTML(authState.user.displayName))
   }catch(err){
    errBox.textContent=err.message||'Sign-in failed'
   }
  }
  $('#login-submit').onclick=doLogin
  $('#login-pass').onkeydown=e=>{if(e.key==='Enter')doLogin()}

  $('#rec-submit').onclick=async()=>{
   const email=$('#rec-email').value.trim()
   const st=$('#rec-status')
   st.textContent=''
   if(!email){st.textContent='Enter your email address.';return}
   try{
    await apiRequest('/api/auth/recovery/request',{method:'POST',skipCsrf:true,body:{email}})
    st.textContent='If an active account exists for that email, a recovery link has been dispatched.'
   }catch(err){
    st.textContent=err.message||'Could not request recovery'
   }
  }
  return
 }

 const u=authState.user
 view.innerHTML=`<div class="auth-wrap stack">
  <div class="row between">
   <div><h1>Account &amp; Workspaces</h1><p class="muted">${escapeHTML(u.displayName)} · ${escapeHTML(u.email)}${u.isPlatformAdmin?' · Platform Administrator':''}</p></div>
   <div class="row" style="flex-wrap:wrap">
    <a class="btn primary" href="#post-review">POST Review</a>
    <a class="btn" href="#publish" id="acct-publish">Review &amp; Publish</a>
    <a class="btn" href="#drafts">Drafts</a>
    <a class="btn" href="#import">Import local drafts</a>
    <button type="button" class="btn" id="acct-signout">Sign out</button>
   </div>
  </div>
  ${notice?`<div class="panel pad" role="status">${notice}</div>`:''}
  ${authState.pendingInviteToken?`<div class="panel pad row between"><div><b>Pending workspace invitation</b><small class="muted">You opened an invitation link before signing in.</small></div><button type="button" class="btn primary" id="acct-accept-pending">Accept invitation</button></div>`:''}
  <div id="account-workspaces" class="stack"></div>
  <div id="account-admin" class="stack"></div>
 </div>`

 renderResumeBanner()
 $('#acct-signout').onclick=()=>performLogout()
 const pendingBtn=$('#acct-accept-pending')
 if(pendingBtn)pendingBtn.onclick=()=>inviteTokenView(authState.pendingInviteToken)
 await renderWorkspaceSection($('#account-workspaces'))
 if(location.hash.slice(1)!=='account')return
 if(u.isPlatformAdmin){
  await renderAdminUsersSection($('#account-admin'))
 }
}
