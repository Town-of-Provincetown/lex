// Partition the continuous text without changing imported blocks or citation ownership.
const sourceHashes=SOURCE_HASHES
const types=new Map([['ol','Ordered list'],['ul','Unordered list'],['div','Paragraph group'],['blockquote','Quotation'],['h3','Heading'],['p','Paragraph'],['aside','Note']])
const passages={},passageOf=new Map(),originalText=new Map(),edits=new Map(),journals={}
function illustration(b){
 return figures[b.c+b.n]&&pageBlocks[b.c+b.n].at(-1)===b
}
for(const c of codes){
 const list=passages[c]=[]
 let passage
 for(const b of streams[c]){
  originalText.set(b,b.text)
  const topic=titleAt(c,b.n)
  const locked=!b.text||c==='h'&&b.n===55
  if(!passage||b.num||b.kind||locked||topic!==passage.topic||b.owner!==passage.start.owner){
   passage={start:b,topic,items:[],locked}
   list.push(passage)
  }
  passageOf.set(b,passage)
  if(!locked)passage.items.push(b)
  if(locked||b.kind||illustration(b))passage=null
 }
}
function validRange(items,type){
 const first=items[0],passage=passageOf.get(first)
 if(!passage||!types.has(type)||items.length>1&&['h3','p','aside'].includes(type))return false
 const offset=passage.items.indexOf(first),index=streams[first.c].indexOf(first)
 return offset>=0&&items.every((b,i)=>passage.items[offset+i]===b&&streams[first.c][index+i]===b&&
  blocks.get(token(b))===b&&originalText.get(b)===b.text)
}
function currentGroup(items){
 const group=edits.get(items[0])
 if(group&&group.items.length!==items.length)return false
 return items.every(b=>edits.get(b)===group)?group:false
}
function proposed(items,type){
 if(!validRange(items,type))return
 const before=currentGroup(items)
 if(before===false||before?.type===type)return
 return {items,type,before}
}
function install(items,group){
 for(const b of items){
  if(group)edits.set(b,group)
  else edits.delete(b)
 }
}
// Replay only complete, consistent journals. Undo is itself an event.
function replay(c,event){
 const {stack,log}=journals[c]
 if(!Number.isFinite(event.time)||Math.abs(event.time)>8.64e15)return false
 let change
 if(event.undo!==undefined){
  change=stack.at(-1)
  if(!change||event.undo!==change.id)return false
  install(change.items,change.before)
  stack.pop()
 }else{
  const items=event.ids.map(id=>blocks.get(c+'/'+id))
  change=proposed(items,event.type)
  if(!change||items[0].c!==c||event.owner!==(items[0].owner||'')||
     JSON.stringify(event.text)!==JSON.stringify(items.map(b=>b.text)))return false
  change.id=log.length
  install(items,change)
  stack.push(change)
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
function applyType(items,type,legacy=false){
 const first=items[0]
 return record(first.c,{time:Date.now(),ids:items.map(b=>b.id),owner:first.owner||'',text:items.map(b=>b.text),type,legacy})
}
for(const c of codes){
 const journal=journals[c]={key:'lex:editorial:v1:'+c+':'+edition[c]+':'+sourceHashes[c],log:[],stack:[]}
 try{journal.saved=localStorage.getItem(journal.key)}catch{journal.temporary=true;continue}
 if(journal.saved!==null){
  try{
   const events=JSON.parse(journal.saved)
   if(!Array.isArray(events)||!events.every(event=>replay(c,event)))throw Error()
  }catch{
   for(const b of streams[c])edits.delete(b)
   journal.invalid=true
   journal.log=[];journal.stack=[]
  }
 }else if(c==='g'&&edition.g==='2026-10-05'){
  const items=passageOf.get(sections.get('g/4-2-1'))?.items.slice(1)
  if(items?.length===8&&items.every((b,i)=>b.text.startsWith((i+1)+'. '))){
   const old=JSON.stringify({type:'ol',source:sourceHashes.g,children:items.map(b=>b.id)})
   if(localStorage.getItem('lex:structure:'+edition.g+':g:4-2-1')===old)applyType(items,'ol',true)
  }
 }
}
function editorialParent(b){
 if(!b.owner||ambiguous.has(b.c+'/'+b.owner))return
 const parent=sections.get(b.c+'/'+b.owner)
 if(parent?.parts.includes(b))return parent
}
function groupHTML({items,type},start,q='',preview=false){
 const list=type==='ol'||type==='ul',tag=list?'li':'span'
 const parent=editorialParent(items[0])
 const contents=items.map((b,i)=>{
  const link=preview||parent&&!b.num||i?'':permalink(b)
  return `<${tag} class="block" ${preview?'':'id="block-'+b.id+'"'}><span>${linked(b,b===start?q:'')}</span>${link}</${tag}>`
 }).join('')
 return `<${type} class="editorial ${list?'motions':''}" ${list?'role="list"':type==='div'?'role="group"':''}>${contents}</${type}>`
}
function structuredBlock(b,start,q='',preview=false){
 const group=edits.get(b)
 if(!group)return blockHTML(b,b===start?q:'',preview)
 return group.items[0]===b?groupHTML(group,start,q,preview):''
}
