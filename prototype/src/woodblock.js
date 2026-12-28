// Connects Lex to the WoodBlock shell, which owns the address and Back.
// goTo() is the one way for Lex to change its own screen.
let goTo=(hash,replace)=>{
 if(!replace){location.hash=hash;return}
 history.replaceState(history.state,'','#'+hash)
 window.dispatchEvent(new Event('hashchange'))
}
// The address to share. In WoodBlock it opens the same passage in WoodBlock.
function shareURL(hash){
 if(document.documentElement.dataset.embed!=='woodblock')return new URL('#'+hash,location.href).href
 const path=lexLinks.path(hash)
 return location.origin+'/woodblock/#/lex'+(path==='home'?'':'/'+path)
}
{
 const own=location.hash.slice(1),hash=lexLinks.hash(own)
 if(hash&&hash!==own)history.replaceState(history.state,'','#'+hash)
}
;(() => {
 const embed=new URLSearchParams(location.search).get('embed')
 if(parent===window||!['woodblock','page'].includes(embed))return
 document.documentElement.dataset.embed=embed
 for(const src of ['/design-system/system.js','/design-system/kit/v1/tool.js']){
  const script=document.createElement('script')
  script.async=false
  script.src=src
  if(src.endsWith('/tool.js')&&embed==='woodblock')script.onload=connect
  document.head.append(script)
 }

 function connect(){
  const kit=window.woodblockKit
  const editions=()=>typeof edition==='undefined'?{}:edition
  const pathOf=hash=>lexLinks.path(hash,editions())
  const route=()=>pathOf(location.hash.slice(1))
  let current=route()
  // A path holds less than Lex's hash: a search result also remembers its
  // search. Keep the hash, so Back returns to exactly the same screen.
  const remembered=new Map()
  // The shell repeats a new path to its frame. Until it does, ignore paths that
  // came from here, or a fast typist would lose the last letters.
  const sent=new Set()
  function show(hash,replace){
   const path=pathOf(hash)
   if(path.includes('/'))remembered.set(path,hash)
   const moved=path!==current
   current=path
   kit.replaceHash(hash)
   if(!moved)return
   if(!replace){sent.clear();sent.add(path)}
   else if(sent.size)sent.add(path)
   window.woodblock.notify(path,replace?'replace':'push')
  }
  goTo=show
  kit.connect({
   id:'lex',
   route,
   go(path){
    if(sent.has(path)){sent.clear();return true}
    sent.clear()
    const hash=remembered.get(path)||lexLinks.hash(path)
    if(!hash)return false
    if(path!==current){
     current=path
     kit.replaceHash(hash)
    }
    return true
   }
  })
  // Some of Lex's own code still sets the hash, for example after signing out.
  window.addEventListener('hashchange',()=>{
   const hash=location.hash.slice(1)
   if(pathOf(hash)!==current)show(hash)
  })
  // Runs after Lex's own click handlers, which keep the clicks they use.
  window.addEventListener('click',e=>{
   if(e.defaultPrevented||e.button||e.ctrlKey||e.metaKey||e.shiftKey||e.altKey)return
   const a=e.target.closest?.('a[href^="#"]')
   if(!a)return
   e.preventDefault()
   show(a.hash.slice(1))
  })
 }
})()
