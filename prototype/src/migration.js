// Legacy browser-local draft export (works offline/static) and server import wizard (#7).
function canonicalSortClient(value){
 if(value===null||typeof value!=='object')return value
 if(Array.isArray(value))return value.map(canonicalSortClient)
 const out={}
 for(const key of Object.keys(value).sort()){
  if(value[key]!==undefined)out[key]=canonicalSortClient(value[key])
 }
 return out
}

function sha256HexSync(str){
 const bytes=new TextEncoder().encode(str)
 const K=[
  0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
  0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
  0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
  0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
  0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
  0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
  0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
  0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2
 ]
 const H=[0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19]
 const l=bytes.length,bitLen=l*8
 const paddedLen=((l+9+63)>>6)<<6
 const buf=new Uint8Array(paddedLen)
 buf.set(bytes)
 buf[l]=0x80
 const dv=new DataView(buf.buffer)
 dv.setUint32(paddedLen-8,Math.floor(bitLen/0x100000000),false)
 dv.setUint32(paddedLen-4,bitLen>>>0,false)
 const w=new Uint32Array(64)
 const r=(x,n)=>(x>>>n)|(x<<(32-n))
 for(let o=0;o<paddedLen;o+=64){
  for(let i=0;i<16;i++)w[i]=dv.getUint32(o+i*4,false)
  for(let i=16;i<64;i++){
   const s0=r(w[i-15],7)^r(w[i-15],18)^(w[i-15]>>>3)
   const s1=r(w[i-2],17)^r(w[i-2],19)^(w[i-2]>>>10)
   w[i]=(w[i-16]+s0+w[i-7]+s1)>>>0
  }
  let [a,b,c,d,e,f,g,h]=H
  for(let i=0;i<64;i++){
   const S1=r(e,6)^r(e,11)^r(e,25)
   const ch=(e&f)^(~e&g)
   const t1=(h+S1+ch+K[i]+w[i])>>>0
   const S0=r(a,2)^r(a,13)^r(a,22)
   const maj=(a&b)^(a&c)^(b&c)
   const t2=(S0+maj)>>>0
   h=g;g=f;f=e;e=(d+t1)>>>0;d=c;c=b;b=a;a=(t1+t2)>>>0
  }
  H[0]=(H[0]+a)>>>0;H[1]=(H[1]+b)>>>0;H[2]=(H[2]+c)>>>0;H[3]=(H[3]+d)>>>0
  H[4]=(H[4]+e)>>>0;H[5]=(H[5]+f)>>>0;H[6]=(H[6]+g)>>>0;H[7]=(H[7]+h)>>>0
 }
 return Array.from(H,v=>v.toString(16).padStart(8,'0')).join('')
}

async function computeCanonicalDigestClient(value){
 const json=JSON.stringify(canonicalSortClient(value))
 if(globalThis.crypto&&globalThis.crypto.subtle){
  try{
   const buf=await globalThis.crypto.subtle.digest('SHA-256',new TextEncoder().encode(json))
   return Array.from(new Uint8Array(buf),b=>b.toString(16).padStart(2,'0')).join('')
  }catch{}
 }
 return sha256HexSync(json)
}

function scanLocalLegacyDrafts(){
 const found={}
 let keys=[]
 try{keys=Object.keys(localStorage)}catch{return {found:{},storageUnavailable:true}}

 for(const key of keys){
  const mEd=key.match(/^lex:editorial:v1:([gphz]):([^:]+):([0-9a-f]+)(:previous)?$/)
  if(mEd){
   const [,c,ed,sha,prev]=mEd
   try{
    const parsed=JSON.parse(localStorage.getItem(key))
    if(!Array.isArray(parsed)||!parsed.length)continue
    found[c]??={edition:ed,checksum:sha,base:parsed[0]?.base??(shared[c]?.head??null),events:[],sources:[]}
    found[c].sources.push(key)
    if(prev){
     found[c].previousEvents=parsed
    }else{
     found[c].edition=ed
     found[c].checksum=sha
     found[c].base=parsed[0]?.base??(shared[c]?.head??null)
     found[c].events=parsed
    }
   }catch{}
   continue
  }

  const mGrp=key.match(/^lex:groups:v1:([gphz]):([^:]+):([0-9a-f]+)$/)
  if(mGrp){
   const [,c,ed,sha]=mGrp
   try{
    const parsed=JSON.parse(localStorage.getItem(key))
    if(!Array.isArray(parsed)||!parsed.length)continue
    found[c]??={edition:ed,checksum:sha,base:shared[c]?.head??null,events:[],sources:[]}
    found[c].sources.push(key)
    if(!found[c].events.length){
     const now=Date.now()
     found[c].events=parsed.filter(r=>r&&Array.isArray(r.parts)).map(r=>({
      type:r.type,parts:r.parts,time:now,before:null,legacy:true,base:shared[c]?.head??null
     }))
    }
   }catch{}
   continue
  }

  const mOld=key.match(/^lex:structure:([^:]+):g:4-2-1$/)
  if(mOld){
   const [,ed]=mOld
   try{
    const old=JSON.parse(localStorage.getItem(key))
    if(!old||!Array.isArray(old.children)||!old.children.length)continue
    const sha=old.source||sourceHashes.g
    const items=old.children.map(id=>blocks.get('g/'+id)).filter(Boolean)
    if(!items.length)continue
    found.g??={edition:ed,checksum:sha,base:shared.g?.head??null,events:[],sources:[]}
    found.g.sources.push(key)
    if(!found.g.events.length){
     found.g.events=[{
      type:old.type||'ol',
      parts:items.map(b=>originals.get(b)),
      time:Date.now(),
      before:null,
      legacy:true,
      base:shared.g?.head??null
     }]
    }
   }catch{}
  }
 }

 for(const c of Object.keys(found)){
  if(!found[c].events.length&&!found[c].previousEvents?.length)delete found[c]
 }
 return {found,storageUnavailable:false}
}

async function buildLegacyExportPayload(ownerLabel=''){
 const {found,storageUnavailable}=scanLocalLegacyDrafts()
 const collectionsOut={}
 for(const [c,entry] of Object.entries(found)){
  const clean={
   edition:entry.edition,
   checksum:entry.checksum,
   base:entry.base??null,
   events:entry.events||[],
  }
  if(Array.isArray(entry.previousEvents)&&entry.previousEvents.length){
   clean.previousEvents=entry.previousEvents
  }
  collectionsOut[c]=clean
 }
 const body={
  schema:'lex-draft-export/v1',
  origin:location.origin&&location.origin!=='null'?location.origin:'file://',
  exportedAt:new Date().toISOString(),
  ownerLabel:(ownerLabel||'').trim()||(authState.user?.displayName||authState.user?.email||'Browser-local editor'),
  collections:collectionsOut,
 }
 const exportDigest=await computeCanonicalDigestClient(body)
 return {
  payload:{...body,exportDigest},
  meta:found,
  storageUnavailable,
 }
}

function exportDraftsView(){
 syncReader=null
 if(modal.open)modal.close()
 input.value=''
 const {found,storageUnavailable}=scanLocalLegacyDrafts()
 const entries=Object.entries(found)
 const defaultOwner=authState.user?.displayName||authState.user?.email||''

 view.innerHTML=`<div class="wb-stack" data-gap="wide">
  <div class="wb-heading"><div><h1>Export browser-local drafts</h1><p>Create a portable <code>lex-draft-export/v1</code> archive without erasing local storage.</p></div>
  <a class="wb-button" href="${isSignedIn()?'#import':'#catalog'}">${isSignedIn()?'Go to Import →':'Back to Library'}</a></div>
  ${storageUnavailable?'<div class="wb-notice" data-kind="warn" role="alert">Browser storage is unavailable in this session.</div>':''}
  <section class="wb-card wb-stack">
   <h2>Discovered local drafts</h2>
   ${entries.length?entries.map(([c,info])=>`<div class="wb-row wb-between">
    <div class="wb-stack"><b>${escapeHTML(collections[c]?.[1]||c)}</b>
    <small>Edition ${escapeHTML(info.edition)} · ${info.events.length} event(s)${info.previousEvents?.length?' · '+info.previousEvents.length+' previous backup event(s)':''}</small>
    <small>Keys: ${escapeHTML(info.sources.join(', '))}</small></div>
    <span class="wb-status" data-kind="ok">Ready</span>
   </div>`).join(''):'<p class="wb-muted">No legacy browser-local drafts (<code>lex:editorial:v1:*</code>, <code>lex:groups:v1:*</code>, or <code>lex:structure:*</code>) were found in this browser origin.</p>'}
   <label class="wb-field">Owner label (optional)<input id="export-owner" value="${escapeHTML(defaultOwner)}" placeholder="e.g. Jane Doe"></label>
   <div class="wb-row">
    <button type="button" class="wb-button" data-kind="primary" id="download-export" ${entries.length?'':'disabled'}>Download JSON export</button>
    <button type="button" class="wb-button" id="copy-export" ${entries.length?'':'disabled'}>Copy export JSON</button>
   </div>
   <div id="export-status" role="status" class="wb-muted"></div>
   <div class="wb-field"><textarea id="export-preview" readonly hidden aria-label="Export JSON preview"></textarea></div>
  </section>
 </div>`

 async function generate(){
  const owner=$('#export-owner').value
  const {payload}=await buildLegacyExportPayload(owner)
  const json=JSON.stringify(payload,null,2)
  const pre=$('#export-preview')
  pre.hidden=false
  pre.value=json
  return {payload,json}
 }

 const dl=$('#download-export')
 if(dl)dl.onclick=async()=>{
  const {json}=await generate()
  const date=new Date().toISOString().slice(0,10)
  const blob=new Blob([json],{type:'application/json'})
  const url=URL.createObjectURL(blob)
  const a=document.createElement('a')
  a.href=url
  a.download='lex-drafts-export-'+date+'.json'
  document.body.append(a)
  a.click()
  a.remove()
  setTimeout(()=>URL.revokeObjectURL(url),1000)
  $('#export-status').textContent='Downloaded lex-drafts-export-'+date+'.json. Browser-local drafts remain intact.'
 }

 const cp=$('#copy-export')
 if(cp)cp.onclick=async()=>{
  const {json}=await generate()
  try{
   await navigator.clipboard.writeText(json)
   $('#export-status').textContent='Copied export JSON to clipboard. Browser-local drafts remain intact.'
  }catch{
   $('#export-preview').select()
   $('#export-status').textContent='Select and copy the JSON above.'
  }
 }
}

function importDraftsView(){
 syncReader=null
 if(modal.open)modal.close()
 input.value=''
 if(authState.staticMode){
  view.innerHTML=`<div class="auth-wrap stack"><h1>Import drafts</h1>
   <div class="panel pad stack"><p class="muted">Server import is unavailable in static offline mode. Export your drafts here and import them on the server instance.</p>
   <a class="btn primary" href="#export-drafts">Export local drafts</a></div></div>`
  return
 }
 if(!isSignedIn()){
  view.innerHTML=`<div class="auth-wrap stack"><h1>Import browser-local drafts</h1>
   <div class="panel pad stack"><p class="muted">Sign in to preview and import a <code>lex-draft-export/v1</code> file into your account or team workspace.</p>
   <div class="row"><a class="btn primary" href="#account">Sign in</a><a class="btn" href="#export-drafts">Export local drafts</a></div></div></div>`
  return
 }

 const writableWorkspaces=authState.workspaces.filter(w=>w.kind==='team'&&w.effectiveCapabilities?.structural_editing)
 const scopeOptions=['<option value="personal">Personal</option>',...writableWorkspaces.map(w=>`<option value="${escapeHTML(w.id)}">${escapeHTML(w.name)} (Team)</option>`)].join('')
 let currentPayload=null
 let currentPreview=null

 view.innerHTML=`<div class="auth-wrap stack">
  <div class="row between"><div><h1>Import local drafts</h1><p class="muted">Preview changes before creating private drafts. Browser storage is never erased.</p></div>
  <div class="row"><a class="btn" href="#export-drafts">Export local drafts</a><a class="btn" href="#drafts">View all drafts</a></div></div>
  <section class="panel pad stack">
   <h2>1. Choose or paste export JSON</h2>
   <label>Upload <code>lex-draft-export/v1</code> file<input type="file" id="import-file" accept=".json,application/json"></label>
   <label>Or paste export JSON<textarea class="bm-textarea" id="import-json" placeholder='{"schema":"lex-draft-export/v1",...}'></textarea></label>
   <div class="row">
    <button type="button" class="btn primary" id="import-preview-btn">Preview import</button>
    <button type="button" class="btn" id="import-from-browser">Load from this browser’s storage</button>
    <button type="button" class="btn" id="import-cancel-btn">Cancel</button>
   </div>
   <div id="import-err" role="alert" class="muted"></div>
  </section>
  <section class="panel pad stack" id="import-preview-panel" hidden></section>
  <section class="panel pad stack" id="import-result-panel" hidden></section>
 </div>`

 const jsonInput=$('#import-json')
 const fileInput=$('#import-file')
 const errBox=$('#import-err')
 const previewPanel=$('#import-preview-panel')
 const resultPanel=$('#import-result-panel')

 function resetWizard(){
  currentPayload=null
  currentPreview=null
  errBox.textContent=''
  previewPanel.hidden=true
  previewPanel.innerHTML=''
  resultPanel.hidden=true
  resultPanel.innerHTML=''
 }

 fileInput.onchange=async()=>{
  const file=fileInput.files?.[0]
  if(!file)return
  jsonInput.value=await file.text()
 }

 $('#import-from-browser').onclick=async()=>{
  errBox.textContent=''
  const {payload}=await buildLegacyExportPayload()
  if(!Object.keys(payload.collections).length){
   errBox.textContent='No browser-local drafts found in this browser origin.'
   return
  }
  jsonInput.value=JSON.stringify(payload,null,2)
 }

 $('#import-cancel-btn').onclick=()=>{
  jsonInput.value=''
  fileInput.value=''
  resetWizard()
 }

 $('#import-preview-btn').onclick=async()=>{
  errBox.textContent=''
  previewPanel.hidden=true
  previewPanel.innerHTML=''
  resultPanel.hidden=true
  let parsed
  try{
   parsed=JSON.parse(jsonInput.value)
  }catch{
   errBox.textContent='Invalid JSON syntax.'
   return
  }
  try{
   const preview=await apiRequest('/api/imports/preview',{method:'POST',body:{payload:parsed}})
   currentPayload=parsed
   currentPreview=preview
   renderPreview(preview)
  }catch(err){
   previewPanel.hidden=true
   errBox.textContent=err.message||'Import preview failed'
  }
 }

 function renderPreview(preview){
  const entries=Object.values(preview.collections||{})
  const hasStale=entries.some(e=>e.staleCitations?.length>0)
  const hasUnsupported=entries.some(e=>e.unsupportedEdition)
  const hasDup=entries.some(e=>e.alreadyImported)
  previewPanel.hidden=false
  previewPanel.innerHTML=`<h2>2. Review import preview</h2>
   <div class="muted">Owner: <b>${escapeHTML(preview.ownerLabel||'Unknown')}</b> · Origin: ${escapeHTML(preview.origin||'Unknown')}${preview.exportedAt?' · Exported '+new Date(preview.exportedAt).toLocaleString():''}</div>
   ${entries.map(e=>{
    const staleList=(e.staleCitations||[]).map(s=>`<li>${escapeHTML(s.reason||'Stale citation')} ${s.blockIds?('('+escapeHTML(s.blockIds.join(', '))+')'):''}</li>`).join('')
    const groupsSummary=(e.candidateGroups||[]).map(g=>`${escapeHTML(types.get(g.type)||g.type)}: ${escapeHTML(g.children[0])}${g.children.length>1?' – '+escapeHTML(g.children.at(-1)):''}`).join('; ')
    return `<div class="panel pad stack" style="background:var(--surface-subtle)">
     <div class="row between"><b>${escapeHTML(e.collectionTitle)} (${escapeHTML(e.sourceEditionId)})</b>
      <span class="tag ${e.unsupportedEdition?'amber':e.alreadyImported?'amber':e.staleCitations?.length?'amber':'green'}">
       ${e.unsupportedEdition?'Unsupported edition':e.alreadyImported?'Already imported':e.staleCitations?.length?e.staleCitations.length+' stale warning(s)':'Ready to import'}
      </span></div>
     <small>${e.validGroupCount} valid group(s) · ${e.eventCount} editorial history event(s)${e.previousEventCount?' · '+e.previousEventCount+' backup event(s)':''}</small>
     ${groupsSummary?`<small>Provisions: ${groupsSummary}</small>`:''}
     ${staleList?`<ul class="muted" style="margin:4px 0 0 18px">${staleList}</ul>`:''}
    </div>`
   }).join('')}
   <div class="two" style="margin:0">
    <label>Destination scope<select class="bm-select" id="import-scope">${scopeOptions}</select></label>
    <label>Draft title (optional)<input class="bm-input" id="import-title" maxlength="300" placeholder="Imported draft"></label>
   </div>
   ${hasStale?`<label class="row" style="gap:8px"><input type="checkbox" id="import-rebase"><span>Confirm stale rebase (import surviving non-conflicting groups and preserve full history)</span></label>`:''}
   <div class="row">
    <button type="button" class="btn primary" id="import-commit-btn" ${hasUnsupported||hasDup?'disabled':''}>Confirm import</button>
    <button type="button" class="btn" id="import-abort-btn">Cancel</button>
   </div>
   <div id="import-commit-err" role="alert" class="muted"></div>`

  $('#import-abort-btn').onclick=()=>{resetWizard()}
  $('#import-commit-btn').onclick=async()=>{
   const cErr=$('#import-commit-err')
   cErr.textContent=''
   const scopeVal=$('#import-scope').value
   const targetScope=scopeVal==='personal'?'personal':'workspace'
   const workspaceId=targetScope==='workspace'?scopeVal:null
   const title=($('#import-title').value||'').trim()||null
   const allowStaleRebase=Boolean($('#import-rebase')?.checked)
   try{
    const res=await apiRequest('/api/imports/commit',{
     method:'POST',
     body:{
      payload:currentPayload,
      targetScope,
      workspaceId,
      title,
      allowStaleRebase,
     },
    })
    previewPanel.hidden=true
    resultPanel.hidden=false
    resultPanel.innerHTML=`<h2>Import complete</h2>
     <p class="muted">Created ${(res.imported||[]).length} private draft(s). Browser-local storage was not modified.</p>
     <div class="stack">${(res.imported||[]).map(item=>`<div class="row between">
      <b>${escapeHTML(item.document.title)}</b>
      <button type="button" class="btn primary open-imported" data-doc-id="${escapeHTML(item.document.id)}">Open in Structure</button>
     </div>`).join('')}</div>`
    resultPanel.querySelectorAll('.open-imported').forEach(btn=>{
     btn.onclick=()=>openServerDraft(btn.dataset.docId,'structure')
    })
   }catch(err){
    cErr.textContent=err.message||'Import failed'
   }
  }
 }
}
