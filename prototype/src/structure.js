let lastPassage
function structure(){
 const fromReader=!!$('#law')
 syncReader=null
 if(modal.open)modal.close()
 input.value=''
 const example=sections.get('g/4-2-1')
 const landing=lastHash===''&&activeBlock===streams.g.find(b=>b.n===12)
 const saved=passageOf.get(blocks.get(history.state?.structure))
 let passage=saved||(fromReader&&!landing?passageOf.get(activeBlock):lastPassage)
 let selected=[],type='ol',preview=false
 function open(target,items=[]){
  passage=lastPassage=target
  history.replaceState({structure:token(target.start)},'')
  selected=items
  type=edits.get(items[0])?.type||'ol'
  preview=false
  paint()
  scrollTo(0,0)
 }
 function options(entries,value){
  return entries.map(([key,label])=>`<option value="${key}" ${key===value?'selected':''}>${escapeHTML(label)}</option>`).join('')
 }
 function paint(){
  const {start,topic,items}=passage,c=start.c,list=passages[c],journal=journals[c]
  const parent=editorialParent(start),target=parent||start
  const title=b=>(b.owner&&!b.num?'§ '+b.owner+' · ':'')+b.text.slice(0,60)
  const runs=list.filter(x=>x.topic===topic)
  const latest=journal.stack.at(-1)
  const selection=selected.slice()
  const children=start.num&&items.length>1?items.slice(1):items
  const showParent=parent&&!items.includes(parent)||preview&&start.num&&!selection.includes(start)
  function choice(b){
   const group=edits.get(b)
   const badge=group&&group.items[0]===b?`<button class="link pick" data-index="${items.indexOf(b)}">Edit ${types.get(group.type).toLowerCase()} · ${group.items.length}</button>`:''
   return badge+`<label><input type="checkbox" ${selection.includes(b)?'checked':''}><span>${escapeHTML(b.text)}</span></label>`
  }
  view.innerHTML=`<div class="editwrap">
   <div class="row between"><h1>Structure editor</h1><span class="tag">Source text locked</span></div>
   <p class="muted">Choose adjacent blocks within one passage. Printed labels, wording and citation boundaries stay fixed.</p>
   <div class="editnav">
    <label>Collection<select id="collection">${options(codes.map(k=>[k,collections[k][1]]),c)}</select></label>
    <label>Topic<select id="topic">${options([...new Set(list.map(x=>x.topic))].map(t=>[t,t]),topic)}</select></label>
    <label>Passage<select id="passage">${options(runs.map(x=>[x.start.id,title(x.start)]),start.id)}</select></label>
   </div>
   <div class="editgrid">
    <section class="panel pad">
     <div class="row between"><span class="eyebrow">${collections[c][2]} edition</span><a class="link" href="${address(target)}">View in Library →</a></div>
     <h2>${start.owner?'§ '+start.owner:topic}</h2>
     ${showParent?'<p class="lead">'+escapeHTML(target.text)+'</p>':''}
     ${!preview&&children!==items?'<div class="leadchoice">'+choice(start)+'</div>':''}
     ${preview?`<div class="listpreview" tabindex="-1"><div class="eyebrow">Preview · ${types.get(type)}</div>${groupHTML({items:selection,type},null,'',true)}</div>`:
     items.length?`<div class="row between selectbar"><b id="count" role="status"></b><button class="link" id="all"></button></div>
     <fieldset aria-label="Source blocks">${children.map(choice).join('')}</fieldset>`:'<p>No editable child blocks here. Choose another passage.</p>'}
    </section>
    <aside class="panel pad stack">
     <h2>${preview?'Review structure':'Selection'}</h2>
     <small>${parent?'Citation · § '+parent.num:'No unique parent · first block link retained'}</small>
     ${preview?`<div class="checks" role="status"></div><button class="btn primary" id="apply">Apply structure</button><button class="btn" id="back">Back to selection</button>`:
     `<label>Structural type<select id="type">${options([...types],type)}</select></label>
      <small id="hint" role="status"></small><button class="btn primary" id="group">Preview structure</button>
      <a class="btn primary" id="readGroup" href="${address(parent||selection[0]||start)}">Read in context →</a>`}
     <hr>
     <h2>Editorial history</h2>
     <small>${collections[c][1]} · ${edition[c]} · ${journal.temporary?'Changes last until reload.':'Local to this browser.'} No legislative changes or publication.</small>
     <div role="alert" id="warning">${journal.invalid?'Saved history could not be verified. Editing disabled.':''}</div>
     ${latest&&!preview?`<button class="btn" id="undo">Undo last edit · ${types.get(latest.type)}</button>`:''}
     <div class="events">${journal.log.slice().reverse().map(({event,change})=>{
      const first=change.items[0],undo=event.undo!==undefined
      const before=types.get(change.before?.type)||'Source blocks',after=types.get(change.type)
      return `<button class="event" data-id="${change.id}"><b>${undo?'Undo · '+after+' → '+before:(event.legacy?'Imported · ':'')+before+' → '+after}</b>
      <small>${first.owner?'§ '+first.owner+' · ':''}${first.id} – ${change.items.at(-1).id}</small>
      <small>${new Date(event.time).toLocaleString()}</small></button>`
     }).join('')||'<small>No edits for this edition.</small>'}</div>
    </aside>
   </div></div>`
  $('#collection').onchange=e=>open(passages[e.target.value].find(x=>x.items.length>1)||passages[e.target.value][0])
  $('#topic').onchange=e=>open(list.find(x=>x.topic===e.target.value))
  $('#passage').onchange=e=>open(runs.find(x=>x.start.id===e.target.value))
  for(const button of view.querySelectorAll('.event'))button.onclick=()=>{
   const group=journal.log[button.dataset.id].change
   open(passageOf.get(group.items[0]),group.items)
  }
  function conflict(){$('#warning').textContent='History changed or source mismatch. Reload before editing.'}
  if($('#undo'))$('#undo').onclick=()=>{
   if(!record(c,{time:Date.now(),undo:latest.id}))return conflict()
   open(passageOf.get(latest.items[0]),latest.before?.items||[])
  }
  if(preview){
   function verified(){
    const wrapper=$('.listpreview .editorial')
    return wrapper?.localName===type&&wrapper.children.length===selection.length&&
     selection.every((b,i)=>wrapper.children[i].textContent===originalText.get(b))&&proposed(selection,type)
   }
   $('#apply').disabled=!verified()
   $('.checks').textContent=verified()?'✓ Exact text and order verified':'Verification failed. Return to selection.'
   $('#apply').onclick=()=>{
    if(!verified()){$('.checks').textContent='Verification failed. Return to selection.';$('#apply').disabled=true;return}
    if(!applyType(selection,type))return conflict()
    open(passage,selection)
    $('#readGroup').focus({preventScroll:true})
   }
   $('#back').onclick=()=>{preview=false;paint();$('#group').focus()}
   return
  }
  const boxes=[...view.querySelectorAll('input[type=checkbox]')]
  function count(){
   selected=items.filter((b,i)=>boxes[i].checked)
   const group=currentGroup(selected),valid=validRange(selected,'ol')
   if($('#count')){
    $('#count').textContent=selected.length+' of '+items.length+' selected'
    $('#all').textContent=selected.length?'Clear selection':'Select all '+children.length+(children!==items?' child blocks':'')
   }
   $('#hint').textContent=!selected.length?'Select blocks to preview. Use Shift-click for a range.':
    !valid?'Select adjacent blocks without gaps.':group===false?'Select one complete group or only ungrouped blocks.':
    !validRange(selected,type)?'This type requires one block.':group?'Current type · '+types.get(group.type):'Preview before applying.'
   $('#group').disabled=journal.invalid||!proposed(selected,type)
   $('#readGroup').hidden=!group
   if(group)$('#readGroup').href=address(parent&&parent===start?parent:selected[0])
  }
  let anchor
  boxes.forEach((box,i)=>box.onclick=e=>{
   if(e.shiftKey&&anchor!==undefined)for(const el of boxes.slice(Math.min(anchor,i),Math.max(anchor,i)+1))el.checked=box.checked
   anchor=i
   count()
  })
  for(const button of view.querySelectorAll('.pick'))button.onclick=()=>open(passage,edits.get(items[button.dataset.index]).items)
  if($('#all'))$('#all').onclick=()=>{boxes.forEach((box,i)=>box.checked=!selected.length&&children.includes(items[i]));anchor=undefined;count()}
  $('#type').onchange=e=>{type=e.target.value;count()}
  $('#group').onclick=()=>{preview=true;paint();$('.listpreview').focus();scrollTo(0,0)}
  count()
 }
 open(passage||passageOf.get(example)||passages.g[0])
}
