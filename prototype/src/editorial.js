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
 const {log,lookup}=journals[c]
 if(!Number.isFinite(event.time)||Math.abs(event.time)>8.64e15)return false
 let change
 if(event.undo!==undefined){
  change=log[event.undo]?.change
  if(!change||event.undo!==change.id||!groupStore.get(c).has(change))return false
  install(c,change,change.before)
 }else{
  const items=event.parts.map(part=>lookup.get(part))
  const before=event.before===null?null:log[event.before]?.change
  if((before?.id??null)!==event.before||!items.every(Boolean)||groupError(items,event.type,before))return false
  change={id:log.length,items,type:event.type,before,parent:isList(event.type)?listParent(items):null}
  install(c,before,change)
 }
 log.push({event,change})
 return true
}
function record(c,event){
 const journal=journals[c]
 if(journal.invalid)return false
 if(!journal.temporary){
  try{
   if(localStorage.getItem(journal.key)!==journal.saved)return false
  }catch{journal.temporary=true}
 }
 if(!replay(c,event))return false
 if(!journal.temporary){
  try{
   journal.saved=JSON.stringify(journal.log.map(row=>row.event))
   localStorage.setItem(journal.key,journal.saved)
  }catch{journal.temporary=true}
 }
 return true
}
function applyType(items,type,before){
 const c=items[0].c
 const event={time:Date.now(),parts:items.map(b=>originals.get(b)),type,before:before?.id??null}
 return record(c,event)&&groupFor.get(items[0])
}
for(const c of codes){
 groupStore.set(c,new Set())
 const lookup=new Map(streams[c].map(b=>[originals.get(b),b]))
 const journal=journals[c]={key:'lex:editorial:v1:'+c+':'+edition[c]+':'+sourceHashes[c],log:[],lookup}
 let legacy
 try{
  journal.saved=localStorage.getItem(journal.key)
  if(journal.saved===null)legacy=localStorage.getItem(storageKey(c))
 }catch{journal.temporary=true;continue}
 if(journal.saved!==null){
  try{
   const events=JSON.parse(journal.saved)
   if(!Array.isArray(events)||!events.every(event=>replay(c,event)))throw Error()
  }catch{
   for(const b of streams[c])groupFor.delete(b)
   groupStore.get(c).clear()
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
   if(Array.isArray(records))for(const r of records){
    if(Array.isArray(r?.parts))record(c,{time:Date.now(),parts:r.parts,type:r.type,before:null,legacy:true})
   }
  }catch{journal.temporary=true}
 }
}
