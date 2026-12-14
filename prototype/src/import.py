"""Build Lex from the four pinned Town editions in catalog-pin.json. Requires Poppler, PyMuPDF and Pillow."""
import base64, hashlib, io, json, subprocess, sys, urllib.request
from pathlib import Path

root = Path(__file__).resolve().parent


def load_pin():
    pin = json.loads((root / 'catalog-pin.json').read_text(encoding='utf-8'))
    assert pin['release_version'] == 'v1.0.0' and pin['canonical_edition'] == '2026-12-14.1'
    by_code = {r['collection_code']: r for r in pin['reads'] if 'collection_code' in r}
    rows = (root / 'SHA256SUMS').read_text(encoding='utf-8').splitlines()
    assert len(rows) == 4, f"Expected 4 SHA256SUMS rows, got {len(rows)}"
    for code, row in zip('gphz', rows):
        sha, name = row.split()
        pinned = by_code[code]
        assert sha == pinned['pdf_sha256'] and name == pinned['filename']
    return pin, by_code


def main():
    pin, by_code = load_pin()
    if '--verify-only' in sys.argv:
        print(f"Verified {pin['release_version']} ({pin['canonical_edition']}) for {sorted(by_code)}")
        return

    import fitz
    from PIL import Image

    pages = {}
    images = {}
    for key in 'gphz':
        pinned = by_code[key]
        sha = pinned['pdf_sha256']
        name = pinned['filename']
        count = pinned['page_count']
        f = Path(name)
        if not f.exists():
            if '--offline' in sys.argv:
                raise FileNotFoundError(f"Offline mode: missing local PDF {name} for {pinned['id']}@{pinned['edition']}")
            urllib.request.urlretrieve(pinned['source_url'], f)
        raw_bytes = f.read_bytes()
        assert len(raw_bytes) == pinned['byte_size'], f"{name}: byte_size mismatch"
        assert hashlib.sha256(raw_bytes).hexdigest() == sha, f"{name}: sha256 mismatch"
        raw = subprocess.check_output(['pdftotext', '-layout', name, '-']).decode().split('\f')[:-1]
        assert len(raw) == count, f"{name}: page_count {len(raw)} != {count}"
        pages[key] = [x.strip('\n') for x in raw]
        with fitz.open(name) as doc:
            for i, p in enumerate(doc, 1):
                if i == 1 or not p.get_image_info():
                    continue
                pix = p.get_pixmap(matrix=fitz.Matrix(2, 2))
                img = Image.frombytes('RGB', (pix.width, pix.height), pix.samples)
                buf = io.BytesIO()
                img.save(buf, format='WEBP', quality=82)
                images[key + str(i)] = base64.b64encode(buf.getvalue()).decode()
                if not raw[i - 1].strip():
                    pages[key][i - 1] = subprocess.check_output(
                        ['tesseract', 'stdin', 'stdout'], input=pix.tobytes('png')
                    ).decode().strip()
    print('Pages with images', images.keys())
    for obj, name in [(pages, 'pages'), (images, 'images')]:
        (root / (name + '.json')).write_text(json.dumps(obj, ensure_ascii=False).replace('<', '\\u003c'))


if __name__ == '__main__':
    main()
