"""Build Lex from the four pinned Town editions. Requires Poppler, PyMuPDF and Pillow."""
import base64,hashlib,json,subprocess,urllib.request,io
from pathlib import Path
import fitz
from PIL import Image
root=Path(__file__).resolve().parent
url='https://raw.githubusercontent.com/Town-of-Provincetown/tools/bfc1b53fb6b0c03f7140e9712c6903fa5fd53536/lex-lean/regulations_source/'
pages={}
images={}
for key,row,count in zip('gphz',(root/'SHA256SUMS').read_text().splitlines(),[102,58,55,138],strict=True):
    sha,name=row.split()
    f=Path(name)
    if not f.exists(): urllib.request.urlretrieve(url+name,f)
    assert hashlib.sha256(f.read_bytes()).hexdigest()==sha
    raw=subprocess.check_output(['pdftotext','-layout',name,'-']).decode().split('\f')[:-1]
    assert len(raw)==count
    pages[key]=[x.strip('\n') for x in raw]
    with fitz.open(name) as doc:
        for i,p in enumerate(doc,1):
            if i==1 or not p.get_image_info():continue
            pix=p.get_pixmap(matrix=fitz.Matrix(2,2))
            img=Image.frombytes('RGB',(pix.width,pix.height),pix.samples)
            buf=io.BytesIO()
            img.save(buf,format='WEBP',quality=82)
            images[key+str(i)]=base64.b64encode(buf.getvalue()).decode()
            if not raw[i-1].strip():
                pages[key][i-1]=subprocess.check_output(['tesseract','stdin','stdout'],input=pix.tobytes('png')).decode().strip()
print('Pages with images',images.keys())
for obj,name in [(pages,'pages'),(images,'images')]:
    (root/(name+'.json')).write_text(json.dumps(obj,ensure_ascii=False).replace('<','\\u003c'))
