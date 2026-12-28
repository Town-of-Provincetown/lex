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
 view.innerHTML=`<div class="amendment-example wb-stack" data-gap="wide">
  <div class="wb-heading">
   <div><h1>Review an amendment</h1><p>Service fees and idle charges · Paragraph 2</p></div>
   <span class="wb-status" data-kind="warn">Hypothetical draft</span>
  </div>
  <div class="review-source wb-row wb-between">
   <a class="wb-link wb-row" href="#code/2026-11-09/p/4-10-3">@arrow-left@ Parking and Traffic · § 4-10-3</a>
   ${source}
  </div>
  <div class="comparison wb-equal">${versions.map((v,i)=>`<section class="wb-card wb-stack">
   <div class="wb-row wb-between"><h2>${i?'Proposed wording':'Source wording'}</h2><small class="wb-small wb-muted">${v.date}</small></div>
   <p class="wb-quote">${escapeHTML(paragraph).replace(wording,v.change)}</p>
  </section>`).join('')}</div>
  <section class="scenario wb-card wb-stack">
   <h2>When would the idle fee apply?</h2>
   <p class="wb-muted">The draft would extend the grace period by 15 minutes. Assume the vehicle stays parked after charging ends.</p>
   <div class="wb-equal">
    <div class="wb-range">
     <div><label for="minutes">Minutes since charging ended</label><output for="minutes" id="elapsed"></output></div>
     <input id="minutes" type="range" min="0" max="60" value="20" step="1">
     <div aria-hidden="true"><span>0</span><span>15</span><span>30</span><span>45</span><span>60</span></div>
    </div>
    <div id="impact" class="wb-panel wb-rows" aria-live="polite" aria-atomic="true"></div>
   </div>
  </section>
 </div>`
 const minutes=$('#minutes')
 minutes.oninput=()=>{
  $('#elapsed').value=minutes.value+' min'
  $('#impact').innerHTML=versions.map(v=>{
   const past=minutes.valueAsNumber>v.minutes
   return `<div class="wb-row wb-between"><b>${v.name} · ${v.minutes} min</b>
    <span class="wb-status" data-kind="${past?'warn':'ok'}">${past?'Past grace period':'Within grace period'}</span></div>`
  }).join('')
 }
 minutes.oninput()
}
