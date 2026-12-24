// Compare one hypothetical edit against the pinned paragraph, preserving its wording.
function review(){
 syncReader=null
 if(modal.open)modal.close()
 input.value=''
 const paragraph=tidy(pages.p[20].split('\n\n').find(x=>x.includes('Upon completion of an electric vehicle'))||'')
 const wording='fifteen (15)'
 if(!paragraph.includes(wording)){
  view.innerHTML='<p>The source paragraph could not be matched. '+source+'</p>'
  return
 }
 const versions=[
  {name:'Source',date:'Nov 9, 2026',minutes:15,change:'<del>fifteen (15)</del>'},
  {name:'Draft',date:'Example only',minutes:30,change:'<ins>thirty (30)</ins>'}
 ]
 view.innerHTML=`<div class="amendment-example">
  <div class="wb-heading row between">
   <div><h1>Review an amendment</h1><p class="muted">Service fees and idle charges · Paragraph 2</p></div>
   <span class="wb-status tag amber" data-kind="warn">Hypothetical draft</span>
  </div>
  <div class="row between review-source">
   <a class="row link" href="#code/2026-11-09/p/4-10-3">@arrow-left@ Parking and Traffic · § 4-10-3</a>
   ${source}
  </div>
  <div class="two comparison">${versions.map((v,i)=>`<section class="panel wb-card">
   <div class="row between"><h2>${i?'Proposed wording':'Source wording'}</h2><small>${v.date}</small></div>
   <p class="quote">${escapeHTML(paragraph).replace(wording,v.change)}</p>
  </section>`).join('')}</div>
  <section class="panel wb-card scenario">
   <h2>When would the idle fee apply?</h2>
   <p class="muted">The draft would extend the grace period by 15 minutes. Assume the vehicle stays parked after charging ends.</p>
   <div class="two">
    <div class="time-control">
     <div class="row between"><label for="minutes">Minutes since charging ended</label><output for="minutes" id="elapsed"></output></div>
     <input id="minutes" type="range" min="0" max="60" value="20" step="1">
     <div class="ticks" aria-hidden="true"><span>0</span><span>15</span><span>30</span><span>45</span><span>60</span></div>
    </div>
    <div id="impact" aria-live="polite" aria-atomic="true"></div>
   </div>
  </section>
 </div>`
 const minutes=$('#minutes')
 minutes.oninput=()=>{
  $('#elapsed').value=minutes.value+' min'
  $('#impact').innerHTML=versions.map(v=>{
   const past=minutes.valueAsNumber>v.minutes
   return `<div class="row between"><b>${v.name} · ${v.minutes} min</b>
    <span class="wb-status tag ${past?'amber':'green'}" data-kind="${past?'warn':'ok'}">${past?'Past grace period':'Within grace period'}</span></div>`
  }).join('')
 }
 minutes.oninput()
}
