"""Build a small HTML reader with sibling images and a portable single-file reader."""
from pathlib import Path
import argparse
import re
import json
import base64
from repository import published

root = Path(__file__).resolve().parent


def load(name):
    return (root / name).read_text(encoding='utf-8')


def build_reader(baseline=False, out_dir=None, jurisdiction_dir=None):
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
    s = s.replace('LEX_HARBOR', load('harbor.svg'))
    digests = [line.split()[0] for line in load('SHA256SUMS').splitlines()]
    pin = json.loads(load('catalog-pin.json'))
    assert pin['release_version'] == 'v1.0.0' and pin['canonical_edition'] == '2026-12-14.1'
    pinned_by_code = {r['collection_code']: r['pdf_sha256'] for r in pin['reads'] if 'collection_code' in r}
    assert len(digests) == 4
    for code, digest in zip('gphz', digests, strict=True):
        assert pinned_by_code[code] == digest, f'Catalog pin checksum mismatch for {code}'
    s = s.replace('SOURCE_HASHES', json.dumps(dict(zip('gphz', digests, strict=True))))
    icons = json.loads(load('icons.json'))
    s = re.sub('@([a-z-]+)@', lambda m: icons[m[1]], s)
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


def main():
    parser = argparse.ArgumentParser(description='Build Lex HTML reader outputs.')
    parser.add_argument('--baseline', action='store_true', help='Build with empty baseline structure/history')
    parser.add_argument('--out-dir', default=None, help='Output directory (defaults to prototype/)')
    parser.add_argument('--jurisdiction-dir', default=None, help='Jurisdiction archive directory')
    args = parser.parse_args()
    build_reader(
        baseline=args.baseline,
        out_dir=args.out_dir,
        jurisdiction_dir=args.jurisdiction_dir,
    )


if __name__ == '__main__':
    main()
