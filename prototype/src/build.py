"""Build a small HTML reader with sibling images and a portable single-file reader."""
from pathlib import Path
import argparse
import hashlib
import shutil
import re
import json
import base64
from repository import published

root = Path(__file__).resolve().parent


def load(name):
    return (root / name).read_text(encoding='utf-8')


def build_reader(baseline=False, out_dir=None, jurisdiction_dir=None, pages_dir=None):
    out = Path(out_dir).resolve() if out_dir else root.parent
    out.mkdir(parents=True, exist_ok=True)

    js_modules = [
        'woodblock.js',
        'home.js',
        'review.js',
        'lab.js',
        'provisions.js',
        'stream.js',
        'groups.js',
        'shared.js',
        'sync.js',
        'editorial.js',
        'review-batch.js',
        'structure-access.js',
        'migration.js',
        'collab-crdt.js',
        'auth-ui.js',
        'workspace-ui.js',
        'post-review-ui.js',
    ]
    if (root / 'publish-ui.js').exists():
        js_modules.append('publish-ui.js')

    s = load('shell.html').replace('FONT_DATA', load('inter.woff2.b64'))
    s = s.replace('LIBRARY_PRINTS', load('library-prints.svg'))
    s = s.replace('CATALOG_JS', load('catalog.js').replace('SKYLINE', load('harbor.svg')))
    s = s.replace('CATALOG_CSS', load('catalog.css') + '\n' + load('structure.css') + '\n' + load('post-review.css') + '\n' + load('woodblock.css'))
    s = s.replace('READER_JS', '\n'.join(load(f) for f in js_modules))
    home = load('home.html').replace('LEX_HARBOR', load('harbor.svg'))
    s = s.replace('HOME_MARKUP', home)
    digests = [line.split()[0] for line in load('SHA256SUMS').splitlines()]
    pin = json.loads(load('catalog-pin.json'))
    assert pin['release_version'] == 'v1.0.0' and pin['canonical_edition'] == '2026-12-14.1'
    pinned_by_code = {r['collection_code']: r['pdf_sha256'] for r in pin['reads'] if 'collection_code' in r}
    assert len(digests) == 4
    for code, digest in zip('gphz', digests, strict=True):
        assert pinned_by_code[code] == digest, f'Catalog pin checksum mismatch for {code}'
    s = s.replace('SOURCE_HASHES', json.dumps(dict(zip('gphz', digests, strict=True))))
    icons = json.loads(load('icons.json'))
    def with_icons(text):
        return re.sub('@([a-z-]+)@', lambda m: icons[m[1]], text)

    s = with_icons(s)
    s = s.replace('PAGES_JSON', load('pages.json'))
    images = json.loads(load('images.json'))
    assets = out / 'figures'
    assets.mkdir(exist_ok=True)
    for name, data in images.items():
        (assets / (name + '.webp')).write_bytes(base64.b64decode(data))
    shared = published(baseline=baseline, jurisdiction_dir=jurisdiction_dir)
    for filename, embedded in [('index.html', False), ('Lex.html', True)]:
        urls = {
            k: 'data:image/webp;base64,' + v if embedded else 'figures/' + k + '.webp'
            for k, v in images.items()
        }
        (out / filename).write_text(
            s.replace('IMAGE_URLS', json.dumps(urls)).replace('SHARED_DATA', shared, 1),
            encoding='utf-8',
        )

    if pages_dir:
        build_pages(out, Path(pages_dir), with_icons(home), images)


def build_pages(out, site, home, images):
    # Keep portable and hosted builds intact. Only the Pages embed starts in stages.
    site.mkdir(parents=True, exist_ok=True)
    shell, reader = (out / 'index.html').read_text(encoding='utf-8').split('<script>', 1)
    reader, notices = reader.split('</script>', 1)
    bridge = load('woodblock.js')
    if reader.count(bridge) != 1 or '<main id="view"></main>' not in shell:
        raise ValueError('Unexpected reader template')
    # Restore normal dimensions before reading offsets or jumping to a citation.
    reader = ("delete document.documentElement.dataset.pending;\n"
              "delete document.documentElement.dataset.reader;\n"
              + reader.replace(bridge, '', 1)
              + "\ndocument.documentElement.dataset.initialized = 'true';\n").encode()
    digest = hashlib.sha256(reader).hexdigest()
    (site / 'reader.js').write_bytes(reader)
    entry = load('pages-index.html').replace('READER_VERSION', digest)
    integrity = base64.b64encode(bytes.fromhex(digest)).decode()
    shell = shell.replace('<main id="view"></main>', '<main id="view">' + home + '</main>')
    # The embedded kit already provides Inter. Only standalone readers need
    # the inline copy for offline use.
    shell = re.sub(r'@font-face\{font-family:Inter;src:url\(data:[^}]+\}', '', shell)
    # Run the standalone redirect before parsing the embedded layout.
    shell = shell.replace('<style>', entry + '\n<style>', 1)
    startup = load('startup.js').replace('READER_INTEGRITY', 'sha256-' + integrity)
    html = shell + '<script>' + bridge + '\n' + startup + '</script>' + notices
    (site / 'index.html').write_text(html, encoding='utf-8')
    shutil.copyfile(out / 'Lex.html', site / 'Lex.html')
    shutil.copyfile(root / 'woodblock.json', site / 'woodblock.json')
    (site / 'figures').mkdir(exist_ok=True)
    for key in images:
        name = key + '.webp'
        shutil.copyfile(out / 'figures' / name, site / 'figures' / name)


def main():
    parser = argparse.ArgumentParser(description='Build Lex HTML reader outputs.')
    parser.add_argument('--baseline', action='store_true', help='Build with empty baseline structure/history')
    parser.add_argument('--out-dir', default=None, help='Output directory (defaults to prototype/)')
    parser.add_argument('--jurisdiction-dir', default=None, help='Jurisdiction archive directory')
    parser.add_argument('--pages-dir', help='Also package the staged Woodblock entry and portable reader')
    args = parser.parse_args()
    build_reader(
        baseline=args.baseline,
        out_dir=args.out_dir,
        jurisdiction_dir=args.jurisdiction_dir,
        pages_dir=args.pages_dir,
    )


if __name__ == '__main__':
    main()
