// The public example compares two size tests. Neither resolves the legal interpretation.
function lab(){
 syncReader=null
 if(modal.open)modal.close()
 input.value=''
 view.innerHTML=`<div class="rule-lab wb-stack" data-gap="wide">
  <div class="wb-heading">
   <div><h1>Quahog size limits</h1><p>Recreational shellfishing · Provincetown rule 3 and 322 CMR 6.20</p></div>
   <span class="wb-status" data-kind="warn">Size only</span>
  </div>
  <div class="lab-grid wb-equal">
   <section class="wb-card wb-stack">
    <h2>Your catch</h2>
    <div class="wb-choices" role="group" aria-label="Example catches">
     ${['19 in one','20 in one','Split 10 + 10'].map((t,i)=>`<button data-case="${i}">${t}</button>`).join('')}
    </div>
    <div class="lab-fields wb-pair">
     <label class="wb-field">Total quahogs<input type="number" min="1" max="100" value="20" required></label>
     <label class="wb-field">Under 1 inch<input type="number" min="0" max="20" value="1" required></label>
    </div>
    <div id="catch" class="wb-rows"></div>
   </section>
   <section class="wb-card wb-stack" id="result" aria-live="polite" aria-atomic="true"></section>
  </div>
  <div class="wb-strip"><p class="wb-muted">This example tests size only. The legal interpretation remains open.</p>
   <a class="wb-link" href="#code/2026-10-05/g/4-1-1">Browse General By-Laws →</a>
  </div>
 </div>`
 const [total,small]=view.querySelectorAll('.lab-fields input')
 const buttons=view.querySelectorAll('[data-case]')
 const result=$('#result'),box=$('#catch')
 const percent=new Intl.NumberFormat('en-US',{style:'percent',maximumFractionDigits:2})
 function calculate(split=false){
  const n=total.valueAsNumber,s=small.valueAsNumber
  small.max=total.validity.valid?n:100
  buttons.forEach((el,i)=>el.setAttribute('aria-pressed',split?i===2:i<2&&s===1&&n===19+i))
  for(const field of [total,small])field.setAttribute('aria-invalid',!field.validity.valid)
  if(!total.validity.valid||!small.validity.valid){
   box.textContent=''
   result.innerHTML='<h2>Check your catch</h2><p>Enter 1–100 quahogs and an undersized count from zero to the total, in whole numbers.</p>'
   return
  }
  const groups=split?[[10,1],[10,0]]:[[n,s]]
  // Compare whole counts. Display rounding must never affect the outcome.
  const within=groups.every(([count,under])=>20*under<=count)
  box.innerHTML=groups.map(([count,under],i)=>`
   <div class="lab-container">
    <div class="wb-row wb-between"><h3>Container ${i+1}</h3><strong>${percent.format(under/count)} undersized</strong></div>
    <div class="shells wb-tally" aria-hidden="true">${Array.from({length:count},(_,j)=>`<span ${j<under?'data-kind="warn"':''}>@shell@</span>`).join('')}</div>
    <span class="wb-muted wb-small">${under} of ${count} under 1 inch</span>
   </div>`).join('')+(split?'<small class="wb-muted">Editing either count returns the catch to one container.</small>':'')
  const readings=[
   ['Strict local reading',s===0,'Every quahog must measure at least one inch.'],
   ['State tolerance reading',within,'At most 5% of the quahogs in each container may be undersized.']
  ]
  const explanation=split?'The first container has 1 undersized quahog out of 10 (10%). Combining the containers would hide that result.':
   s===1&&n===20?'One in twenty is exactly 5%. This is the smallest catch where the two readings can disagree.':
   s===0?'All quahogs meet the one-inch minimum.':
   `The undersized share (${percent.format(s/n)}) ${within?'falls within':'exceeds'} the 5% tolerance.`
  result.innerHTML=`<h2>The readings ${within&&s?'differ':'agree'}</h2>
   <div class="wb-rows">${readings.map(([title,pass,rule])=>`<div class="lab-reading">
    <div class="wb-row wb-between"><h3>${title}</h3><span class="wb-status" data-kind="${pass?'ok':'warn'}">${pass?'Pass':'Fail'}</span></div>
    <p class="wb-muted">${rule}</p></div>`).join('')}</div>
   <p class="wb-notice">${explanation}</p>`
 }
 buttons.forEach((el,i)=>el.onclick=()=>{
  total.value=i?20:19
  small.value=1
  calculate(i===2)
 })
 total.oninput=small.oninput=()=>calculate()
 calculate()
}
