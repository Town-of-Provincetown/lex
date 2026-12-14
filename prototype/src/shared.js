// Only reviewed operations cross the browser/repository boundary.
const shared=SHARED_DATA
const project='https://github.com/Town-of-Provincetown/lex'
function canonicalValue(v){
 if(v===null||typeof v!=='object')return v
 if(Array.isArray(v))return v.map(canonicalValue)
 const out={}
 for(const k of Object.keys(v).sort()){
  if(v[k]!==undefined)out[k]=canonicalValue(v[k])
 }
 return out
}
const same=(a,b)=>JSON.stringify(canonicalValue(a))===JSON.stringify(canonicalValue(b))
function requireEdit(ok,message='Invalid structural change'){
 if(!ok)throw Error(message)
}
function describeGroup({items,type}){
 const parent=isList(type)?listParent(items):null
 return {type,children:items.map(b=>b.id),parent:parent?.id||null,
  numbering:'preserve',citation:parent?'parent':'individual'}
}
function snapshot(groups){
 return [...groups].sort((a,b)=>positions.get(a.items[0])-positions.get(b.items[0])).map(describeGroup)
}
function hydrate(c,records){
 const index=new Map()
 return records.map((r,i)=>{
  requireEdit(Array.isArray(r.children)&&r.children.length)
  const items=r.children.map(id=>blocks.get(c+'/'+id))
  requireEdit(items.every(b=>positions.has(b)),'Unresolved block ID')
  const error=groupError(items,r.type,null,index)
  requireEdit(!error,error)
  const group={id:-1-i,type:r.type,items,parent:isList(r.type)?listParent(items):null}
  requireEdit(same(r,describeGroup(group)),'Citation scope or labels changed')
  for(const b of items)index.set(b,group)
  return group
 })
}
function chapter(c,record){
 const b=blocks.get(c+'/'+record.children[0])
 const number=c==='g'&&b.owner?.match(/^([0-9]+)-/)?.[1]
 return number?'chapter-'+number.padStart(2,'0'):'collection'
}
function delta(before,after){
 const difference=(a,b)=>a.filter(x=>!b.some(y=>same(x,y)))
 return {remove:difference(before,after),add:difference(after,before)}
}
function applyDelta(c,prior,{remove,add}){
 requireEdit(Array.isArray(remove)&&Array.isArray(add)&&remove.length+add.length>0)
 const rest=prior.filter(r=>!remove.some(x=>same(x,r)))
 const next=snapshot(hydrate(c,rest.concat(add)))
 requireEdit(same(delta(prior,next),{remove,add}),'Conflicting edits. Reload and reconcile your draft.')
 return next
}
function validateBatch(batch,prior,base,history){
 const {collection:c,edition:date,checksum,fingerprint,note,remove,add,restore}=batch
 requireEdit(codes.includes(c)&&date===edition[c]&&checksum===sourceHashes[c]&&fingerprint===shared[c].fingerprint,'Source edition changed')
 requireEdit(batch.base===base,'Newer editorial revision. Reload and reconcile your draft.')
 requireEdit(typeof note==='string'&&note.trim()===note&&note.length>0&&note.length<=500,'An editorial note is required')
 if(restore!==null){
  const event=history.find(row=>row.revision===restore)
  requireEdit(event&&same(event.add,remove)&&same(event.remove,add),'Invalid reversal')
 }
 return applyDelta(c,prior,batch)
}
function checkSubmission(batch){
 const {collection,base,edition,checksum,fingerprint,note,remove,add,restore}=batch
 const clean={collection,base,edition,checksum,fingerprint,note,remove,add,restore}
 requireEdit(Object.keys(batch).length===Object.keys(clean).length&&codes.includes(collection))
 const data=shared[collection]
 const next=validateBatch(clean,data.active,data.head,data.history)
 const chapters={}
 for(const r of next)(chapters[chapter(collection,r)]??=[]).push(r)
 return {clean,chapters}
}
for(const c of codes){
 const data=shared[c]
 requireEdit(edition[c]===data.edition&&sourceHashes[c]===data.checksum&&same(data.ids,streams[c].map(b=>b.id)),'Source registry mismatch')
 let base=null,active=[]
 const seen=[]
 for(const event of data.history){
  requireEdit(event.collection===c&&event.approval==='approved'&&typeof event.actor==='string'&&Number.isFinite(Date.parse(event.time)))
  active=validateBatch(event,active,base,seen)
  base=event.revision
  seen.push(event)
 }
 const current=[]
 for(const [key,records] of Object.entries(data.chapters)){
  for(const r of records){
   requireEdit(chapter(c,r)===key,'Incorrect chapter')
   current.push(r)
  }
 }
 requireEdit(data.head===base&&same(active,snapshot(hydrate(c,current))),'History and active structure differ')
 data.active=active
}
