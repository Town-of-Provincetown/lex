// Read the same continuous stream, aliases and resolved links the reader uses.
const {chromium}=require('playwright')
const {createHash}=require('node:crypto')
const fs=require('node:fs')
const path=require('node:path')
const executablePath=process.env.CHROMIUM_PATH||(fs.existsSync('/usr/bin/chromium')?'/usr/bin/chromium':undefined)
async function reader(file,callback,document={path:file}){
 const browser=await chromium.launch({...(executablePath?{executablePath}:{}),args:['--no-sandbox']})
 try{
  const page=await browser.newPage()
  const errors=[]
  page.on('pageerror',e=>errors.push(e.message))
  await page.route('**/*',route=>route.request().resourceType()==='document'?
   route.fulfill(document):route.abort())
  await page.goto('http://lex.local/#structure')
  if(errors.length)throw Error(errors.join('\n'))
  return await callback(page)
 }finally{await browser.close()}
}
async function registry(page){
 const data=await page.evaluate(()=>Object.fromEntries(codes.map(c=>[c,{
  edition:edition[c],checksum:sourceHashes[c],
  aliases:Object.fromEntries([...aliases].filter(([,b])=>b.c===c).map(([id,b])=>[id,b.id])),
  rows:streams[c].map(b=>[b.id,b.num,b.owner,b.kind,b.text,titleAt(c,b.n),
   [...references(b)].map(({target})=>token(target))])
 }])))
 for(const value of Object.values(data)){
  value.ids=value.rows.map(row=>row[0])
  value.fingerprint=createHash('sha256').update(JSON.stringify(value)).digest('hex')
  delete value.rows
 }
 return data
}
module.exports={reader,registry}
if(require.main===module)reader(path.join(__dirname,'../Lex.html'),registry).then(result=>console.log(JSON.stringify(result)))
