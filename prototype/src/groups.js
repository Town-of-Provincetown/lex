// A grouping is a local view of an exact, contiguous source range.
// Keep the source streams and the citation graph independent of this overlay.
const sourceHashes=SOURCE_HASHES
const groupStore=new Map()
const groupFor=new Map()
const originals=new Map()
const positions=new Map()
const storageKey=c=>'lex:groups:v1:'+c+':'+edition[c]+':'+sourceHashes[c]
const oldKey='lex:structure:'+edition.g+':g:4-2-1'
let temporary=false
for(const c of codes){
 streams[c].forEach((b,i)=>{
  positions.set(b,i)
  originals.set(b,JSON.stringify([b.id,b.owner,b.num,b.text]))
 })
}
function listParent(items){
 const first=items[0]
 if(!first?.owner||ambiguous.has(first.c+'/'+first.owner))return null
 const parent=sections.get(first.c+'/'+first.owner)
 if(!parent||positions.get(parent)>=positions.get(first))return null
 return items.every(b=>b.c===first.c&&b.owner===first.owner&&!b.num&&!b.kind&&
  titleAt(b.c,b.n)===titleAt(first.c,first.n)&&parent.parts.includes(b))?parent:null
}
function groupError(items,type){
 if(items.length<2)return 'Select at least two adjacent blocks.'
 const c=items[0].c,start=positions.get(items[0])
 if(items.some((b,i)=>streams[c][start+i]!==b))return 'Fill the gap between selected blocks.'
 if(items.some(b=>groupFor.has(b)))return 'Ungroup the existing range before including it.'
 if(items.some(b=>originals.get(b)!==JSON.stringify([b.id,b.owner,b.num,b.text])))return 'The source changed. Reload to review it.'
 if(type==='ol'&&!listParent(items))return 'Ordered lists require one shared parent. Use a visual group to preserve separate citations.'
 return type==='ol'||type==='group'?'':'Unknown format.'
}
function registerGroup(items,type){
 if(groupError(items,type))return null
 const group={items:[...items],type,parent:type==='ol'?listParent(items):null}
 groupStore.get(items[0].c).add(group)
 for(const b of items)groupFor.set(b,group)
 return group
}
function persist(c){
 const records=Array.from(groupStore.get(c),g=>({type:g.type,parts:g.items.map(b=>originals.get(b))}))
 try{
  localStorage.setItem(storageKey(c),JSON.stringify(records))
  if(c==='g')localStorage.removeItem(oldKey)
 }catch{temporary=true}
}
function ungroup(g){
 const c=g.items[0].c
 groupStore.get(c).delete(g)
 for(const b of g.items)groupFor.delete(b)
 persist(c)
}
for(const c of codes){
 groupStore.set(c,new Set())
 try{
  const saved=localStorage.getItem(storageKey(c))
  if(saved!==null){
   const lookup=new Map(streams[c].map(b=>[originals.get(b),b]))
   for(const r of JSON.parse(saved)){
    if(!Array.isArray(r?.parts))continue
    const items=r.parts.map(x=>lookup.get(x))
    if(items.every(Boolean))registerGroup(items,r.type)
   }
  }else if(c==='g'){
   const old=JSON.parse(localStorage.getItem(oldKey))
   const items=streams.g.filter(b=>b.owner==='4-2-1'&&!b.num)
   if(old?.source===sourceHashes.g&&old.type==='ol'&&items.length===8&&
      items.every((b,i)=>old.children?.[i]===b.id&&b.text.startsWith((i+1)+'. '))&&
      registerGroup(items,'ol'))persist(c)
  }
 }catch{temporary=true}
}
// Wrap existing nodes after rendering. Original IDs, highlights, inline references,
// section links and scroll tracking remain attached to the same source blocks.
function decorateGroups(container,items){
 const nodes=container.querySelectorAll('.block')
 const byBlock=new Map(items.map((b,i)=>[b,nodes[i]]))
 for(const group of new Set(items.map(b=>groupFor.get(b)).filter(Boolean))){
  const members=group.items.map(b=>byBlock.get(b))
  if(members.some((el,i)=>!el||(i&&!(members[i-1].compareDocumentPosition(el)&4))))continue
  const list=group.type==='ol'
  const wrapper=document.createElement(list?'ol':'div')
  wrapper.className=list?'motions':'visualgroup'
  wrapper.setAttribute('role',list?'list':'group')
  wrapper.setAttribute('aria-label',list?'Ordered list in § '+group.parent.num:'Editorial group')
  members[0].before(wrapper)
  for(const el of members){
   // Preserve intervening topic labels, aligned columns and illustrations.
   while(wrapper.nextElementSibling&&wrapper.nextElementSibling!==el)wrapper.append(wrapper.nextElementSibling)
   if(!list){wrapper.append(el);continue}
   const li=document.createElement('li')
   li.id=el.id
   li.className=el.className
   li.append(...el.firstElementChild.childNodes)
   wrapper.append(li)
   el.remove()
  }
 }
}
