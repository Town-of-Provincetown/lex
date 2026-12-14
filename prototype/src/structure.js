// The example is bound to one edition and an exact contiguous range in that edition.
const motionParent=sections.get('g/4-2-1')
const startMotion=streams.g.indexOf(motionParent)
const motionItems=Object.freeze(streams.g.slice(startMotion+1,startMotion+9))
const motionSource=Object.freeze(motionItems.map(b=>Object.freeze([b.id,b.text])))
const groupingKey='lex:structure:'+edition.g+':g:4-2-1'
const grouping=JSON.stringify({type:'ol',source:'GENERAL_SOURCE_HASH',children:motionItems.map(b=>b.id)})
function intact(items){
 return startMotion>=0&&edition.g==='2026-10-05'&&items.length===8&&
  streams.g[startMotion+9]?.num==='4-2-2'&&items.every((b,i)=>
   b===streams.g[startMotion+1+i]&&b.owner==='4-2-1'&&!b.num&&
   b.text.startsWith((i+1)+'. ')&&b.id===motionSource[i][0]&&b.text===motionSource[i][1])
}
let grouped=false,temporary=false
try{grouped=localStorage.getItem(groupingKey)===grouping&&intact(motionItems)}
catch{temporary=true}
function saveGroup(value){
 grouped=value
 try{
  if(value)localStorage.setItem(groupingKey,grouping)
  else localStorage.removeItem(groupingKey)
 }catch{temporary=true}
}
function motionList(start,q='',preview=false){
 return '<ol class="motions" role="list" aria-label="Order of motions">'+motionItems.map(b=>
  `<li ${preview?'':'class="block" id="block-'+b.id+'"'}>${mark(b.text,b===start?q:'')}</li>`).join('')+'</ol>'
}
function structure(){
 syncReader=null
 if(modal.open)modal.close()
 input.value=''
 const valid=intact(motionItems)
 if(!valid){
  view.innerHTML='<section class="panel pad">The source no longer matches the eight expected motions. Grouping is unavailable until the extraction is reviewed.</section>'
  return
 }
 let stage=grouped?'applied':'select'
 const selected=new Set()
 const parentURL=address(motionParent)
 function paint(){
  const choosing=stage==='select',preview=stage==='preview'
  view.innerHTML=`<div class="editwrap">
   <div class="crumbs"><a href="#catalog">Library</a> › <a href="${parentURL}">General By-Laws</a> › § 4-2-1</div>
   <div class="row between"><h1>Structure editor</h1><span class="tag ${grouped?'green':''}">${grouped?'Local grouping applied':'Source text locked'}</span></div>
   <p class="muted title">Organize the eight motions as one list within § 4-2-1. The wording and sequence stay fixed.</p>
   <div class="editgrid">
    <section class="panel pad">
     <div class="row between"><span class="eyebrow">General By-Laws · ${collections.g[2]}</span><a class="link" href="${parentURL}">View in Library →</a></div>
     <h2>§ 4-2-1. Order of motions</h2>
     <p class="lead">${escapeHTML(motionParent.text.replace(/^4-2-1\. Order of motions\. /,''))}</p>
     ${choosing?`<div class="row between selectbar"><b id="count" role="status"></b><button class="link" id="all">Select all 8</button></div>
     <fieldset aria-label="Motions">${motionItems.map((b,i)=>`<label><input type="checkbox" value="${i}" ${selected.has(i)?'checked':''}><span>${escapeHTML(b.text)}</span></label>`).join('')}</fieldset>`:
     `<div class="listpreview"><div class="eyebrow">${preview?'Preview · ':''}Ordered list</div>${motionList(null,'',true)}</div>`}
    </section>
    <aside class="panel pad stack">
     <h2>${choosing?'Selection':preview?'Review grouping':'Grouping applied'}</h2>
     <div class="row between"><span class="muted">Parent provision</span><b>§ 4-2-1</b></div>
     <div class="row between"><span class="muted">Structure</span><b>${choosing?'8 text blocks':'1 list · 8 items'}</b></div>
     <hr>
     ${choosing?'<p>Select all eight blocks to preview the ordered list. You can select them in any order.</p><button class="btn primary" id="group" disabled>Group as ordered list</button>':
      '<div class="checks" role="status"></div><p>The eight items share the citation for § 4-2-1.</p>'+(preview?'<button class="btn primary" id="apply">Apply structure</button><button class="btn" id="back">Back to selection</button>':
      `<a class="btn primary" href="${parentURL}">Read grouped provision →</a><button class="btn" id="undo">Undo grouping</button>`)}
     <small>${temporary?'Changes last for this tab only.':'Changes stay in this browser.'} This prototype does not publish edits or amend the law.</small>
    </aside>
   </div></div>`
  if(choosing){
   const boxes=[...view.querySelectorAll('fieldset input')]
   function count(){
    $('#count').textContent=selected.size+' of 8 selected'
    $('#all').textContent=selected.size===8?'Clear selection':'Select all 8'
    $('#group').disabled=selected.size!==8
   }
   boxes.forEach((el,i)=>el.onchange=()=>{if(el.checked)selected.add(i);else selected.delete(i);count()})
   $('#all').onclick=()=>{const value=selected.size!==8;boxes.forEach(el=>{el.checked=value;el.onchange()})}
   $('#group').onclick=()=>{if(selected.size===8){stage='preview';paint();$('.listpreview').tabIndex=-1;$('.listpreview').focus({preventScroll:true});scrollTo(0,0)}}
   count()
  }else{
   function verified(){
    const nodes=[...view.querySelectorAll('.motions li')]
    return intact(motionItems)&&nodes.length===8&&nodes.every((el,i)=>el.textContent===motionSource[i][1])
   }
   $('.checks').textContent=verified()?'✓ Exact text and order verified':'Verification failed. Return to selection.'
   if(preview){
    $('#apply').disabled=!verified()
    $('#apply').onclick=()=>{
     if(!verified()){$('.checks').textContent='Verification failed. Return to selection.';$('#apply').disabled=true;return}
     saveGroup(true);stage='applied';paint();$('#undo').focus({preventScroll:true});scrollTo(0,0)
    }
    $('#back').onclick=()=>{stage='select';paint();$('#group').focus({preventScroll:true});scrollTo(0,0)}
   }else $('#undo').onclick=()=>{saveGroup(false);stage='select';selected.clear();paint();$('#all').focus({preventScroll:true});scrollTo(0,0)}
  }
 }
 paint()
}
