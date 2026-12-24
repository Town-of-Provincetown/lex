// Test-only composition for local grouping/history unit tests. Never write it
// to the public build. Authentication is exercised against the real server.
const fs = require('node:fs')
const path = require('node:path')
module.exports = function editorFixture(file) {
  const html = fs.readFileSync(file, 'utf8')
  const editor = fs.readFileSync(path.join(__dirname,'structure.js'),'utf8')
  return {
    contentType:'text/html',
    body:html.replace("else if(tab==='structure')openStructure()", "else if(tab==='structure')structure()")
      .replace('onhashchange=render;render();initAuthSession()', () => editor.replace('export function structure()', 'function structure()') +
        '\nonhashchange=render;render();initAuthSession();editorTab.hidden=false;document.body.classList.add("structure-staff");')
  }
}
