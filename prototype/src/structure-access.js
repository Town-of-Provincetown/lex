const editorTab=$('nav a[href="#structure"]')
editorTab.addEventListener('click',e=>{
 if(!$('#law')||!activeBlock||e.ctrlKey||e.metaKey||e.shiftKey)return
 e.preventDefault()
 location.hash='#structure/'+token(activeBlock)
})

function canUseStructure(){
 return isSignedIn() && syncState.status!=='expired-session' &&
  (authState.user.isStructureStaff===true || authState.user.isPlatformAdmin===true)
}

function structureAccess(){
 const staticReader=authState.staticMode
 const link=staticReader?'https://lex-production-c2d88c83.up.railway.app/#account':'#account'
 const denied=isSignedIn() && syncState.status!=='expired-session'
 view.removeAttribute('data-staff')
 view.innerHTML=`<section id="structure-access" class="wb-card wb-stack">
  <h1>Staff access required</h1>
  <p>${denied?'Your account does not have permission to edit structure.':'Sign in to hosted Lex with an authorized staff account to edit structure.'}</p>
  <div class="wb-row"><a class="wb-button" data-kind="primary" href="${link}" ${staticReader?'target="_top"':''}>${denied?'Account':'Staff sign-in'}</a>
  <a class="wb-button" data-kind="quiet" href="#catalog">Library</a></div></section>`
}

async function openStructure(){
 syncReader=null
 if(modal.open)modal.close()
 if(!canUseStructure())return structureAccess()
 const hash=location.hash, user=authState.user.id
 view.setAttribute('data-staff','')
 view.innerHTML='<p role="status">Loading Structure…</p>'
 let editor
 try{
  // Browser module imports are cached. Recheck current staff status on every visit.
  const session=await apiRequest('/api/auth/session')
  if(!session.authenticated || session.user?.id!==user ||
     !(session.user.isPlatformAdmin || session.user.isStructureStaff)){
   editorTab.hidden=true
   document.body.classList.remove('structure-staff')
   if(location.hash===hash)structureAccess()
   return
  }
  editor=await import('/api/structure.js')
 }catch{
  if(location.hash===hash)structureAccess()
  return
 }
 if(location.hash===hash && canUseStructure() && user===authState.user.id)editor.structure()
}
