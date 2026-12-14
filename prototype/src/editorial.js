// Each event points to the active revision it replaces or reverses.
// Replaying edits never modifies the source stream or the citation graph.
const journals={}
function install(c,prior,next){
 const groups=groupStore.get(c)
 if(prior){
  groups.delete(prior)
  for(const b of prior.items)groupFor.delete(b)
 }
 if(next){
  groups.add(next)
  for(const b of next.items)groupFor.set(b,next)
 }
}
function replay(c,event){
 const {log,lookup,seed,redo}=journals[c]
 const find=id=>id<0?seed[-id-1]:log[id]?.change
 if(!Number.isFinite(event.time)||Math.abs(event.time)>8.64e15)return false
 let change
 if(event.redo!==undefined){
  change=redo.at(-1)
  if(!change||change.id!==event.redo||groupError(change.items,change.type,change.before))return false
  install(c,change.before,change)
  redo.pop()
 }else if(event.undo!==undefined){
  change=find(event.undo)
  if(!change||event.undo!==change.id||!groupStore.get(c).has(change))return false
  install(c,change,change.before)
  redo.push(change)
 }else{
  const items=event.parts.map(part=>lookup.get(part))
  const before=event.before===null?null:find(event.before)
  if((before?.id??null)!==event.before||!items.every(Boolean)||groupError(items,event.type,before))return false
  change={id:log.length,items,type:event.type,before,parent:isList(event.type)?listParent(items):null}
  install(c,before,change)
  redo.length=0
 }
 log.push({event,change})
 return true
}
function record(c,event){
 const journal=journals[c]
 if(journal.invalid)return false
 let signedIn=false
 try{signedIn=typeof isSignedIn==='function'&&isSignedIn()}catch{}
 if(signedIn){
  event.base=syncState.currentRevision?(syncState.currentRevision.basePublicRevisionSha??null):shared[c].head
  if(!replay(c,event))return false
  if(typeof onLocalEditorialChange==='function')onLocalEditorialChange(c)
  return true
 }
 if(!journal.temporary){
  try{
   if(localStorage.getItem(journal.key)!==journal.saved)return false
  }catch{journal.temporary=true}
 }
 event.base=shared[c].head
 if(!replay(c,event))return false
 if(!journal.temporary){
  try{
   const saved=JSON.stringify(journal.log.map(row=>row.event))
   localStorage.setItem(journal.key,saved)
   journal.saved=saved
  }catch{journal.temporary=true}
 }
 return true
}
function applyType(items,type,before){
 const c=items[0].c
 const event={time:Date.now(),parts:items.map(b=>originals.get(b)),type,before:before?.id??null}
 return record(c,event)&&groupFor.get(items[0])
}
function seedDraft(c,records){
 const journal=journals[c]
 for(const b of streams[c])groupFor.delete(b)
 groupStore.get(c).clear()
 journal.seed=hydrate(c,records)
 for(const group of journal.seed)install(c,null,group)
 journal.log=[]
 journal.redo=[]
}
function loadDraft(c,events){
 const data=shared[c],journal=journals[c]
 if(!Array.isArray(events)||!events.length)return
 const base=events[0].base??null
 let prior=[]
 for(const row of data.history){
  if(row.base===base)break
  prior=applyDelta(c,prior,row)
 }
 requireEdit(!base||data.history.some(row=>row.revision===base))
 seedDraft(c,prior)
 requireEdit(events.every(e=>(e.base??null)===base&&replay(c,e)))
 if(base!==data.head){
  const draft=snapshot(groupStore.get(c))
  if(!same(draft,data.active)&&!same(prior,draft)){
   journal.stale=delta(prior,draft)
   // Keep a recoverable copy even if the user starts editing the new revision.
   if(journal.saved)localStorage.setItem(journal.key+':previous',journal.saved)
  }
  seedDraft(c,data.active)
 }
}
for(const c of codes){
 groupStore.set(c,new Set())
 const lookup=new Map(streams[c].map(b=>[originals.get(b),b]))
 const journal=journals[c]={key:'lex:editorial:v1:'+c+':'+edition[c]+':'+sourceHashes[c],log:[],lookup}
 seedDraft(c,shared[c].active)
 let legacy
 try{
  journal.saved=localStorage.getItem(journal.key)
  if(journal.saved===null)legacy=localStorage.getItem(storageKey(c))
 }catch{journal.temporary=true;continue}
 if(journal.saved!==null){
  try{
   const events=JSON.parse(journal.saved)
   if(!Array.isArray(events))throw Error()
   loadDraft(c,events)
  }catch{
   seedDraft(c,shared[c].active)
   journal.invalid=true
   journal.log=[]
  }
 }else{
  try{
   let records=JSON.parse(legacy)
   if(legacy===null&&c==='g'){
    const old=JSON.parse(localStorage.getItem(oldKey))
    const items=streams.g.filter(b=>b.owner==='4-2-1'&&!b.num)
    if(old?.source===sourceHashes.g&&old.type==='ol'&&items.length===8&&
       items.every((b,i)=>old.children?.[i]===b.id&&b.text.startsWith((i+1)+'. ')))
     records=[{type:'ol',parts:items.map(b=>originals.get(b))}]
   }
   if(Array.isArray(records)&&shared[c].head){
    loadDraft(c,records.map(r=>({...r,time:Date.now(),before:null,legacy:true})))
   }else if(Array.isArray(records))for(const r of records){
    if(Array.isArray(r?.parts))record(c,{time:Date.now(),parts:r.parts,type:r.type,before:null,legacy:true})
   }
  }catch{seedDraft(c,shared[c].active);journal.invalid=true}
 }
}
