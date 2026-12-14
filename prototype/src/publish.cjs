// Run after building the published reader with a clean browser profile.
// Validation receives plain JSON. Identity and approval come from Actions.
const fs=require('node:fs')
const path=require('node:path')
const crypto=require('node:crypto')
const assert=require('node:assert/strict')
const {reader,registry}=require('./registry.cjs')
const root=path.resolve(__dirname,'../../jurisdictions/provincetown')
const html=path.resolve(__dirname,'../Lex.html')
const encode=value=>JSON.stringify(value,null,2)+'\n'
async function verify(page){
 const actual=await registry(page)
 const expected=await page.evaluate(()=>Object.fromEntries(codes.map(c=>{
  const {edition,checksum,aliases,ids,fingerprint}=shared[c]
  return [c,{edition,checksum,aliases,ids,fingerprint}]
 })))
 assert.deepEqual(actual,expected,'Source text, ownership, aliases or resolved links changed. Reconcile the manifest.')
 await page.evaluate(()=>{
  for(const c of codes){
   requireEdit(same(snapshot(groupStore.get(c)),shared[c].active))
   read(c,1)
   const nodes=[...document.querySelectorAll('#law .block')]
   requireEdit(nodes.length===streams[c].length)
   nodes.forEach((el,i)=>{
    const b=streams[c][i]
    requireEdit(el.id==='block-'+b.id&&el.textContent===(c==='h'&&b.n===55?'MacMillan Pier map':b.text),'Rendered source mismatch '+token(b))
    for(const a of el.querySelectorAll('.xref'))requireEdit(a.hash===address(blocks.get(a.dataset.ref)))
   })
  }
 })
}
async function prepare(page,batch,actor,run,directory=root){
 await verify(page)
 const {clean,chapters}=await page.evaluate(input=>checkSubmission(input),batch)
 const {collection:c,base}=clean
 const folder=await page.evaluate(c=>shared[c].folder,c)
 assert.match(folder,/^[a-z-]+$/)
 const dir=path.join(directory,folder)
 const manifest=path.join(dir,'manifest.json')
 const data=JSON.parse(fs.readFileSync(manifest))
 assert.equal(data.head,base,'Stale branch. Reconcile your draft.')
 const event={...clean,actor,approval:'approved',time:new Date().toISOString(),run}
 const raw=encode(event)
 const revision=crypto.createHash('sha256').update(raw).digest('hex')
 fs.mkdirSync(path.join(dir,'history'),{recursive:true})
 fs.writeFileSync(path.join(dir,'history',revision+'.json'),raw,{flag:'wx'})
 for(const file of fs.readdirSync(path.join(dir,'structure'))){
  if(file.endsWith('.json'))chapters[file.slice(0,-5)]??=[]
 }
 for(const [key,records] of Object.entries(chapters)){
  assert.match(key,/^(chapter-\d+|collection)$/)
  fs.writeFileSync(path.join(dir,'structure',key+'.json'),encode(records))
 }
 fs.writeFileSync(manifest,encode({...data,head:revision}))
 return revision
}
module.exports={verify,prepare}
if(require.main===module)reader(html,async page=>{
 if(process.argv[2]==='--verify')return verify(page)
 const {GITHUB_ACTOR,GITHUB_RUN_ID,GITHUB_REPOSITORY,GITHUB_ACTIONS,LEX_BATCH,LEX_APPROVED}=process.env
 assert.equal(GITHUB_ACTIONS,'true')
 assert.equal(GITHUB_REPOSITORY,'Town-of-Provincetown/lex')
 assert.equal(LEX_APPROVED,'true')
 assert.match(GITHUB_ACTOR,/^[a-zA-Z0-9-]+$/)
 assert.match(GITHUB_RUN_ID,/^\d+$/)
 assert(LEX_BATCH.length<=60000)
 console.log('Validated revision',await prepare(page,JSON.parse(LEX_BATCH),GITHUB_ACTOR,GITHUB_RUN_ID))
})
