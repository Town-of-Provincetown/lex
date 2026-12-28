// A grouping is a local view of an exact, contiguous source range.
// Keep the source streams and the citation graph independent of this overlay.
const sourceHashes=SOURCE_HASHES
const groupStore=new Map()
const groupFor=new Map()
const originals=new Map()
const positions=new Map()
const storageKey=c=>'lex:groups:v1:'+c+':'+edition[c]+':'+sourceHashes[c]
const oldKey='lex:structure:'+edition.g+':g:4-2-1'
const types=new Map([['group','Visual group'],['ol','Ordered list'],['ul','Unordered list'],['blockquote','Quotation'],['h3','Heading'],['p','Paragraph'],['aside','Note']])
const isList=type=>type==='ol'||type==='ul'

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
function groupError(items,type,prior=null,index=groupFor){
 if(!types.has(type))return 'Unknown format.'
 const single=['p','h3','aside'].includes(type)
 if(single&&items.length!==1)return 'Select one block for this type.'
 if(!single&&items.length<2)return 'Select at least two adjacent blocks.'
 const c=items[0].c,start=positions.get(items[0])
 if(items.some((b,i)=>streams[c][start+i]!==b))return 'Fill the gap between selected blocks.'
 if(prior&&(prior.type===type||prior.items.length!==items.length||prior.items.some((b,i)=>b!==items[i])))return 'Choose another type for the entire group.'
 if(items.some(b=>(index.get(b)||null)!==prior))return 'Ungroup the existing range before including it.'
 if(items.some(b=>originals.get(b)!==JSON.stringify([b.id,b.owner,b.num,b.text])))return 'The source changed. Reload to review it.'
 if(isList(type)&&!listParent(items))return 'Lists require one shared parent. Use a visual group to preserve separate citations.'
 if(type==='blockquote'&&items.some(b=>b.owner!==items[0].owner||b.kind||titleAt(c,b.n)!==titleAt(c,items[0].n)))return 'Choose a quotation within one passage.'
 return ''
}
// Wrap existing nodes after rendering. Original IDs, highlights, inline references,
// section links and scroll tracking remain attached to the same source blocks.
function decorateGroups(container,items){
 const nodes=container.querySelectorAll('.block')
 const byBlock=new Map(items.map((b,i)=>[b,nodes[i]]))
 for(const group of new Set(items.map(b=>groupFor.get(b)).filter(Boolean))){
  const members=group.items.map(b=>byBlock.get(b))
  if(members.some((el,i)=>!el||(i&&!(members[i-1].compareDocumentPosition(el)&4))))continue
  const list=isList(group.type)
  const wrapper=document.createElement(group.type==='group'?'div':group.type)
  wrapper.className=list?'motions':group.type==='group'?'visualgroup':'editorial'
  if(list||group.type==='group')wrapper.setAttribute('role',list?'list':'group')
  wrapper.setAttribute('aria-label',list?types.get(group.type)+' in § '+group.parent.num:types.get(group.type))
  members[0].before(wrapper)
  for(const el of members){
   // Preserve intervening topic labels, aligned columns and illustrations.
   while(wrapper.nextElementSibling&&wrapper.nextElementSibling!==el)wrapper.append(wrapper.nextElementSibling)
   if(group.type==='h3'||group.type==='p'){
    wrapper.id=el.id
    wrapper.classList.add(...el.classList)
    wrapper.append(...el.firstElementChild.childNodes)
    if(el.querySelector('.permalink'))wrapper.append(el.querySelector('.permalink'))
    el.remove()
    continue
   }
   if(!list){wrapper.append(el);continue}
   const li=document.createElement('li')
   li.id=el.id
   li.className=el.className
   if(el.dataset.kind)li.dataset.kind=el.dataset.kind
   li.append(...el.firstElementChild.childNodes)
   wrapper.append(li)
   el.remove()
  }
 }
}
