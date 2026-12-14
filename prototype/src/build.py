"""Build a small HTML reader with sibling images and a portable single-file reader."""
from pathlib import Path
import re,json,base64,sys
from repository import published

root=Path(__file__).resolve().parent
out=root.parent

def load(name):
    return (root/name).read_text(encoding='utf-8')

s=load('shell.html').replace('FONT_DATA',load('inter.woff2.b64'))
s=s.replace('CATALOG_JS',load('catalog.js').replace('SKYLINE',load('harbor.svg')))
s=s.replace('CATALOG_CSS',load('catalog.css')+'\n'+load('structure.css')+'\n'+load('post-review.css'))
s=s.replace('READER_JS','\n'.join(load(f) for f in ['provisions.js','stream.js','groups.js','shared.js','sync.js','editorial.js','review-batch.js','structure.js','migration.js','collab-crdt.js','auth-ui.js','workspace-ui.js','post-review-ui.js']))
digests=[line.split()[0] for line in load('SHA256SUMS').splitlines()]
pin=json.loads(load('catalog-pin.json'))
assert pin['release_version']=='v1.0.0' and pin['canonical_edition']=='2026-12-14.1'
pinned_by_code={r['collection_code']:r['pdf_sha256'] for r in pin['reads'] if 'collection_code' in r}
assert len(digests)==4
for code,digest in zip('gphz',digests):
    assert pinned_by_code[code]==digest,f'Catalog pin checksum mismatch for {code}'
s=s.replace('SOURCE_HASHES',json.dumps(dict(zip('gphz',digests))))
icons=json.loads(load('icons.json'))
s=re.sub('@([a-z-]+)@',lambda m:icons[m[1]],s)
s=s.replace('PAGES_JSON',load('pages.json'))
images=json.loads(load('images.json'))
assets=out/'figures'
assets.mkdir(exist_ok=True)
for name,data in images.items():
    (assets/(name+'.webp')).write_bytes(base64.b64decode(data))
shared=published('--baseline' in sys.argv)
for path,embedded in [('index.html',False),('Lex.html',True)]:
    urls={k:'data:image/webp;base64,'+v if embedded else 'figures/'+k+'.webp' for k,v in images.items()}
    (out/path).write_text(s.replace('IMAGE_URLS',json.dumps(urls)).replace('SHARED_DATA',shared,1),encoding='utf-8')
