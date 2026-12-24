// Home and the Woodblock bridge are usable before the edition data arrives.
;(() => {
 const root=document.documentElement
 if(!root.dataset.reader)return
 const reader=root.dataset.reader
 const home=!location.hash||location.hash==='#home'
 const main=document.querySelector('main')
 const message=document.createElement('p')
 message.className='row'
 message.setAttribute('role','status')
 message.hidden=true
 main.before(message)
 let started=false,failed=false,timer
 function pending(){
  clearTimeout(timer)
  const away=!!location.hash && location.hash!=='#home'
  // Keep Home in place on an early click, without flashing it on deep links.
  root.toggleAttribute('data-pending',away&&!home)
  main.setAttribute('aria-busy',String(away))
  message.hidden=true
  if(!away)return
  const direct=document.createElement('a')
  direct.href='Lex.html'+location.hash
  direct.target='_top'
  direct.className='link'
  direct.textContent='Open directly ↗'
  message.replaceChildren(failed?'The reader could not load. ':'Loading Lex… ',direct)
  if(failed){message.hidden=false;main.removeAttribute('aria-busy')}
  else timer=setTimeout(()=>message.hidden=false,1000)
  start()
 }
 function start(){
  if(started)return
  started=true
  const script=document.createElement('script')
  script.src=reader
  script.integrity='READER_INTEGRITY'
  script.onerror=()=>{failed=true;pending()}
  script.onload=()=>{
   if(!root.dataset.initialized){script.onerror();return}
   clearTimeout(timer)
   window.removeEventListener('hashchange',pending)
   message.remove()
   main.removeAttribute('aria-busy')
   delete root.dataset.initialized
  }
  document.head.append(script)
 }
 window.addEventListener('hashchange',pending)
 pending()
 // Give the browser a paint before parsing the edition data and indexing it.
 requestAnimationFrame(()=>requestAnimationFrame(start))
})()
