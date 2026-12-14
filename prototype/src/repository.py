"""Load the immutable editorial chain and the current chapter projections."""
import hashlib
import json
import subprocess
from pathlib import Path

root = Path(__file__).resolve().parents[2]
town = root / 'jurisdictions/provincetown'


def published(baseline=False):
    data = {}
    for path in town.glob('*/manifest.json'):
        manifest = json.loads(path.read_text())
        c = manifest['collection']
        if c in data or manifest['schema'] != 1:
            raise ValueError(f'Invalid manifest {path}')
        folder = path.parent
        head = manifest['head']
        history = []
        files = {f.stem: f for f in (folder/'history').glob('*.json')}
        while head is not None:
            file = files.pop(head)
            raw = file.read_bytes()
            if hashlib.sha256(raw).hexdigest() != head:
                raise ValueError(f'Edited history event {head}')
            event = json.loads(raw)
            commit = subprocess.check_output(
                ['git','log','-1','--format=%H','--diff-filter=A','--',str(file)],
                cwd=root, text=True).strip()
            history.append(dict(event, revision=head, commit=commit))
            head = event['base']
        if files:
            raise ValueError(f'Detached history in {folder}')
        chapters = {f.stem: json.loads(f.read_text()) for f in (folder/'structure').glob('*.json')}
        if baseline:
            manifest['head'] = None
            chapters, history = {}, []
        data[c] = dict(manifest, folder=folder.name, chapters=chapters, history=history[::-1])
    if set(data) != set('gphz'):
        raise ValueError('Missing collection manifests')
    return json.dumps(data, ensure_ascii=True, separators=(',', ':')).replace('<', r'\u003c')
