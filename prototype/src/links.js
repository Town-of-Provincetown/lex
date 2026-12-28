// Every screen has two addresses: Lex's own hash, such as
// #code/2026-11-09/p/4-10-3, and a path that WoodBlock can carry, such as
// catalog/p-2026-11-09/4-10-3. WoodBlock allows three parts of letters,
// digits and hyphens. Lex.html on Pages uses this file to forward old links.
const lexLinks=(()=>{
 const collection=/^[gzph]$/
 const plain=/^[a-z0-9-]+$/i
 // A period in an ID, such as 2310.5, becomes two hyphens.
 const pack=id=>id.replaceAll('.','--')
 const unpack=id=>id.replaceAll('--','.')
 function words(text){
  let q=''
  try{q=decodeURIComponent(text)}catch{}
  return q.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g,'').replace(/(\d)\.(?=\d)/g,'$1~')
   .replace(/[^a-z0-9~]+/g,'-').replace(/^-+|-+$/g,'').replaceAll('~','--').slice(0,120)
 }
 // A hyphen between two digits belongs to a section number. Others were spaces.
 const phrase=text=>unpack(text).replace(/(?<!\d)-|-(?!\d)/g,' ')
 const passage=(date,c,id)=>{
  const detail='catalog/'+c+'-'+date+'/'+pack(id)
  return collection.test(c)&&plain.test(date)&&plain.test(pack(id))?detail:'catalog'
 }
 function path(hash,editions={}){
  const [kind,a='',b='',...rest]=hash.split('/')
  if(!kind||kind==='home')return 'home'
  if(kind==='review'||kind==='lab')return kind
  if(kind==='library')return 'catalog/g/12'
  if(kind==='export-drafts')return 'catalog/export-drafts'
  if(/^section[1-4]$/.test(kind))return passage(editions.p||'current','p','4-10-'+kind.at(-1))
  if(kind==='code')return passage(a,b,rest.join('/'))
  if(kind==='match')return passage(editions[a]||'current',a,b)
  if(kind==='read'&&collection.test(a))return 'catalog/'+a+(plain.test(b)?'/'+b:'/1')
  if(kind==='search'){
   const q=words(a)
   return q?'catalog/find'+(collection.test(b)?'-'+b:'')+'/'+q:'catalog'
  }
  if(collection.test(kind)&&/^\d+$/.test(a))return 'catalog/'+kind+'/'+a
  // Signing in, drafts and publishing happen on the staff site.
  if(/^(structure|account|drafts|import|publish|post-review|setup|invite|reset)$/.test(kind))return 'structure'
  return 'catalog'
 }
 // The shell leaves out the section name when it opens the frame.
 function hash(path){
  const parts=path.split('/')
  if(parts[0]==='catalog'&&parts.length>1)parts.shift()
  const [place,detail='']=parts
  if(parts.length===1)return /^(home|catalog|structure|review|lab|export-drafts)$/.test(place)?place:null
  if(parts.length!==2||!detail)return null
  const found=place.match(/^find(?:-([gzph]))?$/)
  if(found)return 'search/'+encodeURIComponent(phrase(detail))+'/'+(found[1]||'')
  const text=place.match(/^([gzph])-(\d{4}-\d\d-\d\d|current)$/)
  if(text)return 'code/'+text[2]+'/'+text[1]+'/'+unpack(detail)
  if(!collection.test(place))return null
  return /^\d+$/.test(detail)?place+'/'+detail:'read/'+place+'/'+detail
 }
 // Only the published site moves. A local copy and a framed page stay.
 function openInWoodblock(){
  if(top!==window||location.hostname!=='town-of-provincetown.github.io'||
     /\/(?:staging|development)\//.test(location.pathname))return false
  const own=location.hash.slice(1),to=hash(own)?own.replace(/^(?!catalog)/,'catalog/'):path(own)
  const section=/^(home|structure|review|lab)$/.test(own)?own:to
  location.replace('/woodblock/#/lex'+(section==='home'?'':'/'+section))
  return true
 }
 return {path,hash,openInWoodblock}
})()
