// Exercise publication in a disposable Git repository. No Town text is committed.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path')
const {execFileSync}=require('node:child_process')
const assert=require('node:assert/strict')
const {reader}=require('./registry.cjs')
const {prepare,verify}=require('./publish.cjs')
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lex-review-'))
const town=path.join(dir,'jurisdictions/provincetown')
const file=path.join(dir,'prototype/Lex.html')
function run(command,...args){
 return execFileSync(command,args,{cwd:dir,encoding:'utf8',stdio:'pipe'}).trim()
}
function build(){run('python','prototype/src/build.py')}
function commit(){
 run('git','add','jurisdictions')
 run('git','-c','user.name=Test','-c','user.email=test@example.invalid','commit','-m','Reviewed test')
 build()
 return run('git','rev-parse','HEAD')
}
async function payload(page,note){
 await page.fill('#reason',note)
 await page.click('#prepare')
 return JSON.parse(await page.inputValue('.handoff textarea'))
}
;(async()=>{
 fs.cpSync(__dirname,path.join(dir,'prototype/src'),{recursive:true})
 fs.cpSync(path.resolve(__dirname,'../../jurisdictions/provincetown'),town,{recursive:true})
 run('git','init','--quiet')
 // Regression fixtures always start at the source edition.
 for(const folder of fs.readdirSync(town)){
  const base=path.join(town,folder)
  const m=path.join(base,'manifest.json')
  fs.writeFileSync(m,JSON.stringify({...JSON.parse(fs.readFileSync(m)),head:null}))
  fs.rmSync(path.join(base,'history'),{recursive:true,force:true})
  for(const name of fs.readdirSync(path.join(base,'structure')))
   fs.writeFileSync(path.join(base,'structure',name),'[]')
 }
 commit()
 const batch=await reader(file,async p=>{
  await p.click('#all')
  await p.click('#group')
  await p.click('#apply')
  await p.click('#undo')
  await p.click('#redo')
  await p.click('#saveDraft')
  await p.reload()
  await p.click('#reviewDraft')
  assert.equal(await p.locator('.publication .diff').count(),8)
  return payload(p,'Preserve the order of motions <reviewed>')
 })
 assert.ok(!JSON.stringify(batch).includes('to adjourn'))
 const original=await reader(file,async p=>{
  assert.equal(await p.evaluate(()=>groupFor.size),0)
  for(const patch of [{base:'old'},{edition:'2030'},{fingerprint:'wrong'},{actor:'fake'},{note:''},
    {add:[{...batch.add[0],parent:'4-1-1'}]},{add:[{...batch.add[0],children:batch.add[0].children.slice().reverse()}]}]){
   await assert.rejects(p.evaluate(input=>checkSubmission(input),{...batch,...patch}))
  }
  const source=await p.evaluate(()=>JSON.stringify([pages,edition,streams.g.map(b=>[b.id,b.owner,b.text])]))
  await prepare(p,batch,'editor','1',town)
  return source
 })
 const sha=commit()
 run('git','bundle','create','editorial.bundle','HEAD','^HEAD~')
 run('git','bundle','verify','editorial.bundle')
 const reversal=await reader(file,async p=>{
  await verify(p)
  await assert.rejects(p.evaluate(input=>checkSubmission(input),batch),/Newer editorial revision/)
  await p.evaluate(()=>{
   const items=sections.get('g/4-2-1').parts.slice(1)
   localStorage.setItem(journals.g.key,JSON.stringify([{time:Date.now(),before:null,type:'ul',parts:items.map(b=>originals.get(b))}]))
  })
  await p.reload()
  await p.click('#reconcile')
  assert.match(await p.innerText('.publication'),/conflicts/)
  await p.click('.publication button')
  await p.setViewportSize({width:390,height:850})
  await p.goto('http://lex.local/#code/2026-10-05/g/4-2-1')
  await p.waitForSelector('#law ol.motions')
  assert.equal(await p.locator('#law ol.motions li').count(),8)
  assert.equal(await p.evaluate(()=>JSON.stringify([pages,edition,streams.g.map(b=>[b.id,b.owner,b.text])])),original)
  await p.click('.refbutton')
  await p.click('.paneltabs button:text("History")')
  await p.click('.timeline summary')
  assert.ok((await p.getAttribute('.timeline a[href*="commit"]','href')).endsWith(sha))
  assert.match(await p.innerText('.timeline'),/editor.*|Preserve the order/)
  await p.click('.timeline [data-restore]')
  return payload(p,'Reverse this presentation change')
 })
 await reader(file,p=>prepare(p,reversal,'publisher','2',town))
 commit()
 await reader(file,async p=>{
  await verify(p)
  assert.deepEqual(await p.evaluate(()=>[groupFor.size,shared.g.history.length]),[0,2])
 })
 const history=path.join(town,'general-bylaws/history')
 fs.appendFileSync(path.join(history,fs.readdirSync(history)[0]),' ')
 const good=fs.readFileSync(file)
 assert.throws(build,/Edited history event/)
 assert.ok(good.equals(fs.readFileSync(file)))
 console.log('PASS shared publication, stale input, reversal and failed rebuild')
})().finally(()=>fs.rmSync(dir,{recursive:true,force:true}))
