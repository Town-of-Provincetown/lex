const editURL=b=>'#structure/'+token(b)
const example=sections.get('g/4-2-1')
const editorTab=$('nav a[href="#structure"]')
editorTab.addEventListener('click',e=>{
 if(!$('#law')||!activeBlock||e.ctrlKey||e.metaKey||e.shiftKey)return
 e.preventDefault()
 location.hash=editURL(activeBlock)
})
function structure(){
 syncReader=null
 if(modal.open)modal.close()
 input.value=''
 const [,key,id]=location.hash.split('/')
 const c=codes.includes(key)?key:'g',stream=streams[c]
 let anchor=blocks.get(c+'/'+id)||(!key?example:stream[0])
 anchor=aliases.get(token(anchor))||anchor
 if(!positions.has(anchor))anchor=stream[0]
 const selected=new Set()
 let last=null,format='group',current=null
 const label=b=>b.owner?'§ '+b.owner:titleAt(b.c,b.n)
 const atTopic=p=>stream.find(b=>b.n>=p)||stream.at(-1)
 const text=b=>c==='h'&&b.n===55?'MacMillan Pier map':b.text
 const selectedItems=()=>[...selected].sort((a,b)=>positions.get(a)-positions.get(b))
 const groups=groupStore.get(c)
 const option=(value,label,active)=>`<option value="${value}" ${active?'selected':''}>${escapeHTML(label)}</option>`
 let previousTopic=''
 view.innerHTML=`<div class="editwrap">
  <div class="row between"><h1>Structure editor</h1><span class="tag">Source text locked</span></div>
  <div class="tools">
   <label>Collection<select id="collection">${codes.map(k=>option(k,collections[k][1],k===c)).join('')}</select></label>
   <label>Jump to topic<select id="topic">${topics[c].map(([p,name])=>option(p,name,titleAt(c,anchor.n)===name)).join('')}</select></label>
   <a href="#structure/g/4-2-1" id="example" class="link">Try § 4-2-1 →</a>
  </div>
  <div class="editgrid">
   <section class="panel sourcepane">
    <div class="row between selbar"><b id="count" role="status">Select adjacent blocks</b><button class="link" id="clear">Clear</button></div>
    <div class="sourceblocks" role="group" aria-label="Source blocks">${stream.map((b,i)=>{
     const topic=titleAt(c,b.n)
     const heading=previousTopic===topic?'':`<h3>${topic}</h3>`
     previousTopic=topic
     return heading+`<label class="pick ${b.kind}" data-i="${i}"><input type="checkbox" value="${i}"><span>${escapeHTML(text(b))}</span></label>`
    }).join('')}</div>
   </section>
   <aside class="panel pad stack inspector"></aside>
  </div></div>`
 const pane=$('.sourceblocks'),inspector=$('.inspector'),labels=[...pane.querySelectorAll('.pick')]
 const row=b=>labels[positions.get(b)]
 const box=b=>row(b).querySelector('input')
 const jump=b=>{
  anchor=b
  pane.scrollTop=Math.max(0,row(b).offsetTop-32)
  $('#topic').value=topics[c].filter(([p])=>p<=b.n).at(-1)[0]
  labels.forEach(el=>el.classList.remove('here'))
  row(b).classList.add('here')
 }
 function reflect(){
  for(const b of stream){
   const g=groupFor.get(b)
   const el=row(b)
   el.classList.toggle('saved',!!g)
   box(b).disabled=!!g
   if(g&&g.items[0]===b)el.dataset.group=g.type==='ol'?'Ordered list':'Visual group'
   else delete el.dataset.group
  }
 }
 function choose(b,on){
  if(on&&groupFor.has(b))return
  if(on)selected.add(b);else selected.delete(b)
  box(b).checked=on
 }
 function clear(){
  for(const b of selected)choose(b,false)
  last=null;current=null
 }
 function showSaved(g){
  clear();current=g;jump(g.items[0]);inspect()
 }
 function inspect(){
  const items=selectedItems()
  const first=items[0]||anchor
  const error=groupError(items,format)
  const listOK=!!items.length&&!!listParent(items)
  $('#count').textContent=items.length?items.length+' selected':'Select adjacent blocks'
  $('#clear').disabled=!items.length&&!current
  const shortcuts=c==='g'&&!groupFor.has(example)&&!groupFor.has(streams.g[positions.get(example)+1])
  inspector.innerHTML=`<div class="row between"><h2>${current?'Saved group':'Selection'}</h2><a class="link" id="inlibrary" href="${address(first)}">Library →</a></div>
   <div class="muted">${escapeHTML(label(first))} · ${collections[c][2]}</div>
   ${current?`<div class="checks" role="status">${current.type==='ol'?'Ordered list':'Visual group'} · ${current.items.length} blocks</div>
   <a class="btn primary" href="${address(current.parent||first)}">Read grouped text →</a>
   <button class="btn" id="undo">Undo grouping</button><button class="link" id="new">Start another group</button>`:
   `<p class="hint">Check two or more blocks. Shift-click the last block to select a range.</p>
   ${shortcuts&&!items.length&&first.owner==='4-2-1'?'<button class="btn" id="all">Select all 8 motions</button>':''}
   <label>Display as<select id="format">${option('group','Visual group',format==='group')}${option('ol','Ordered list',format==='ol')}</select></label>
   <p class="muted">${format==='group'?'Keep each section and citation intact.':'Keep printed labels and cite the parent provision.'}</p>
   <p role="status" class="validation">${error||'✓ Adjacent blocks in source order'}</p>
   ${items.length>1&&error.startsWith('Fill')?'<button class="btn" id="fill">Select everything between</button>':''}
   <button class="btn primary" id="group" ${error?'disabled':''}>Preview grouping</button>`}
   <label>Saved groups · ${groups.size}<select id="saved" ${groups.size?'':'disabled'}><option value="">Choose a group</option>${[...groups].map((g,i)=>option(i,label(g.items[0])+' · '+text(g.items[0]).slice(0,46),g===current)).join('')}</select></label>
   <small>${temporary?'Storage unavailable. Changes last until reload.':'Saved only in this browser.'} No legal text is edited or published.</small>`
  $('#saved').onchange=e=>{if(e.target.value!=='')showSaved([...groups][+e.target.value])}
  if(current){
   $('#undo').onclick=()=>{ungroup(current);clear();reflect();inspect()}
   $('#new').onclick=()=>{clear();inspect()}
   return
  }
  $('#format').onchange=e=>{format=e.target.value;inspect();$('#format').focus()}
  if($('#all'))$('#all').onclick=()=>{
   const motions=stream.slice(positions.get(example)+1,positions.get(example)+9)
   if(motions.every((b,i)=>b.owner==='4-2-1'&&b.text.startsWith((i+1)+'. '))){
    motions.forEach(b=>choose(b,true));format='ol';jump(example);inspect()
   }
  }
  if($('#fill'))$('#fill').onclick=()=>{
   stream.slice(positions.get(first),positions.get(items.at(-1))+1).forEach(b=>choose(b,true))
   inspect()
  }
  $('#group').onclick=()=>preview(items)
 }
 function preview(items){
  if(groupError(items,format))return
  const list=format==='ol',tag=list?'ol':'div',child=list?'li':'p'
  const dialog=document.createElement('dialog')
  dialog.className='groupdialog'
  dialog.setAttribute('aria-label','Preview grouping')
  dialog.innerHTML=`<div class="dialogtop"><small>${collections[c][1]} · ${items.length} blocks</small><h2>${list?'Ordered list · § '+listParent(items).num:'Visual group'}</h2></div>
   <div class="excerpt"><${tag} class="${list?'motions':'visualgroup'}">${items.map(b=>`<${child} data-item>${escapeHTML(text(b))}</${child}>`).join('')}</${tag}></div>
   <div class="dialogend stack"><div class="checks" role="status">✓ Exact text and order verified</div><div class="row between"><button class="btn" id="back">Back</button><button class="btn primary" id="apply">Apply structure</button></div></div>`
  document.body.append(dialog)
  dialog.onclose=()=>dialog.remove()
  dialog.showModal()
  function verify(){
   const nodes=[...dialog.querySelector('.excerpt').firstElementChild.children]
   const valid=!groupError(items,format)&&nodes.length===items.length&&nodes.every((el,i)=>el.textContent===text(items[i]))
   if(!valid){dialog.querySelector('.checks').textContent='Verification failed. Review the selection.';$('#apply').disabled=true}
   return valid
  }
  verify()
  $('#back').onclick=()=>dialog.close()
  $('#apply').onclick=()=>{
   if(!verify())return
   const g=registerGroup(items,format)
   if(!g)return
   persist(c);dialog.close();reflect();showSaved(g)
   $('#undo').focus({preventScroll:true})
  }
 }
 pane.addEventListener('click',e=>{
  const label=e.target.closest('.pick')
  if(!label)return
  const b=stream[+label.dataset.i]
  if(groupFor.has(b)){e.preventDefault();showSaved(groupFor.get(b));return}
  if(e.target.tagName!=='INPUT')return
  current=null
  const i=positions.get(b)
  if(e.shiftKey&&last!==null){
   stream.slice(Math.min(i,last),Math.max(i,last)+1).forEach(x=>choose(x,true))
  }else choose(b,e.target.checked)
  last=i;anchor=b
  if(selected.size===1)format=listParent([b])&&/^\d+[.)] /.test(b.text)?'ol':'group'
  if(format==='ol'&&!listParent(selectedItems()))format='group'
  inspect()
 })
 $('#clear').onclick=()=>{clear();inspect()}
 $('#collection').onchange=e=>{location.hash=editURL(streams[e.target.value][0])}
 $('#topic').onchange=e=>{jump(atTopic(+e.target.value));if(!selected.size){current=null;inspect()}}
 $('#example').onclick=e=>{
  if(c!=='g')return
  e.preventDefault();clear();jump(example)
  const g=groupFor.get(stream[positions.get(example)+1])
  if(g)showSaved(g);else inspect()
 }
 reflect()
 const saved=groupFor.get(anchor)||(anchor===example&&groupFor.get(stream[positions.get(example)+1]))
 if(saved)showSaved(saved);else{jump(anchor);inspect()}
}
