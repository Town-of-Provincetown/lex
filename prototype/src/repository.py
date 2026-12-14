"""Load the immutable editorial chain, edition archives, and current chapter projections."""
import hashlib
import json
import subprocess
from pathlib import Path

root = Path(__file__).resolve().parents[2]
town = root / 'jurisdictions/provincetown'
PROSE_ALLOWED_STATUSES = {'confirmed_public_record', 'synthetic_fixture'}
VALID_REDISTRIBUTION_STATUSES = {'pending_review', 'confirmed_public_record', 'synthetic_fixture'}


def _resolve_git_commit(file: Path, fallback_cwd: Path) -> str:
    try:
        return subprocess.check_output(
            ['git', 'log', '-1', '--format=%H', '--diff-filter=A', '--', file.name],
            cwd=file.parent,
            stderr=subprocess.DEVNULL,
            text=True,
        ).strip()
    except (subprocess.CalledProcessError, OSError):
        try:
            return subprocess.check_output(
                ['git', 'log', '-1', '--format=%H', '--diff-filter=A', '--', str(file)],
                cwd=fallback_cwd,
                stderr=subprocess.DEVNULL,
                text=True,
            ).strip()
        except (subprocess.CalledProcessError, OSError):
            return ''


def _load_and_validate_editions(folder: Path, manifest: dict) -> dict:
    editions_dir = folder / 'editions'
    c = manifest['collection']
    active_edition = manifest.get('activeEdition') or manifest['edition']
    editions = {}

    if not editions_dir.exists():
        editions[manifest['edition']] = {
            'editionDate': manifest['edition'],
            'status': 'effective',
            'approvalDate': None,
            'effectiveDate': None,
            'enactingAuthority': None,
            'renumberAliases': {},
            'priorLinks': {},
            'redistributionStatus': manifest.get('redistributionStatus', 'pending_review'),
            'provisions': None,
        }
        return editions

    for ed_dir in sorted(p for p in editions_dir.iterdir() if p.is_dir()):
        ed_date = ed_dir.name
        ed_json_path = ed_dir / 'edition.json'
        idx_json_path = ed_dir / 'provisions-index.json'
        prose_json_path = ed_dir / 'provisions.json'

        if not ed_json_path.exists() or not idx_json_path.exists():
            raise ValueError(f'Incomplete edition archive in {ed_dir}')

        ed_meta = json.loads(ed_json_path.read_text(encoding='utf-8'))
        idx_rows = json.loads(idx_json_path.read_text(encoding='utf-8'))

        if ed_meta.get('editionDate') != ed_date or ed_meta.get('collection') != c:
            raise ValueError(f'Edition metadata mismatch in {ed_json_path}')

        redist = ed_meta.get('redistributionStatus', 'pending_review')
        if redist not in VALID_REDISTRIBUTION_STATUSES:
            raise ValueError(f'Invalid redistributionStatus {redist} in {ed_json_path}')

        ids = ed_meta.get('ids')
        if not isinstance(ids, list) or not ids or len(set(ids)) != len(ids):
            raise ValueError(f'Missing or duplicate ids in {ed_json_path}')
        id_set = set(ids)

        if not isinstance(idx_rows, list) or len(idx_rows) != len(ids):
            raise ValueError(f'provisions-index.json length mismatch in {idx_json_path}')

        for i, row in enumerate(idx_rows):
            bid = row.get('blockId')
            if not isinstance(bid, str) or not bid or bid != ids[i]:
                raise ValueError(f'Invalid or out-of-order blockId at {i} in {idx_json_path}')
            if row.get('streamIndex') != i:
                raise ValueError(f'Non-sequential streamIndex at {i} in {idx_json_path}')
            sha = row.get('textSha256')
            if not isinstance(sha, str) or len(sha) != 64:
                raise ValueError(f'Invalid textSha256 for {bid} in {idx_json_path}')

        for alias_map_name in ('aliases', 'renumberAliases'):
            alias_map = ed_meta.get(alias_map_name) or {}
            for old_ref, target in alias_map.items():
                clean_target = target.split('/', 1)[1] if '/' in str(target) else str(target)
                if clean_target not in id_set:
                    raise ValueError(
                        f'Ambiguous or missing {alias_map_name} target {old_ref} -> {target} in {ed_json_path}'
                    )

        if ed_date == manifest['edition']:
            if ids != manifest['ids']:
                raise ValueError(f'ids mismatch between manifest and {ed_json_path}')
            if ed_meta.get('pdfSha256') != manifest['checksum']:
                raise ValueError(f'pdfSha256 mismatch in {ed_json_path}')
            if ed_meta.get('fingerprint') != manifest['fingerprint']:
                raise ValueError(f'fingerprint mismatch in {ed_json_path}')

        provisions_payload = None
        if redist == 'pending_review':
            if prose_json_path.exists():
                raise ValueError(
                    f'provisions.json forbidden while redistributionStatus is pending_review ({prose_json_path})'
                )
        elif prose_json_path.exists():
            prose_rows = json.loads(prose_json_path.read_text(encoding='utf-8'))
            if not isinstance(prose_rows, list) or len(prose_rows) != len(idx_rows):
                raise ValueError(f'provisions.json length mismatch in {prose_json_path}')
            for i, p in enumerate(prose_rows):
                if p.get('blockId') != idx_rows[i]['blockId'] or not isinstance(p.get('text'), str):
                    raise ValueError(f'Invalid provision entry at {i} in {prose_json_path}')
                actual_sha = hashlib.sha256(p['text'].encode('utf-8')).hexdigest()
                if actual_sha != idx_rows[i]['textSha256']:
                    raise ValueError(
                        f'textSha256 mismatch for {p.get("blockId")} in {prose_json_path}'
                    )
            if ed_meta.get('topics') and ed_meta.get('pdfSha256') and ed_meta.get('fingerprint'):
                topics = ed_meta['topics']

                def topic_at(page_num: int) -> str:
                    matches = [t[1] for t in topics if t[0] <= page_num]
                    if not matches:
                        raise ValueError(f'Missing topic for page {page_num} in {ed_json_path}')
                    return matches[-1]

                rows = [
                    [
                        idx_rows[i]['blockId'],
                        idx_rows[i].get('provisionNum') or '',
                        idx_rows[i].get('ownerNum'),
                        idx_rows[i].get('kind') or '',
                        prose_rows[i]['text'],
                        topic_at(idx_rows[i]['pageNum']),
                        idx_rows[i].get('citationRefs') or [],
                    ]
                    for i in range(len(idx_rows))
                ]
                reg_obj = {
                    'edition': ed_meta['editionDate'],
                    'checksum': ed_meta['pdfSha256'],
                    'aliases': ed_meta.get('aliases') or {},
                    'rows': rows,
                    'ids': ids,
                }
                expected_fp = hashlib.sha256(
                    json.dumps(reg_obj, separators=(',', ':'), ensure_ascii=False).encode('utf-8')
                ).hexdigest()
                if expected_fp != ed_meta['fingerprint']:
                    raise ValueError(f'Fingerprint mismatch in {ed_json_path}')
            provisions_payload = prose_rows

        status = ed_meta.get('editionStatus')
        if not status:
            status = 'effective' if ed_date == active_edition else 'superseded'

        editions[ed_date] = {
            'editionDate': ed_meta['editionDate'],
            'status': status,
            'approvalDate': ed_meta.get('approvalDate'),
            'effectiveDate': ed_meta.get('effectiveDate'),
            'enactingAuthority': ed_meta.get('enactingAuthority'),
            'renumberAliases': ed_meta.get('renumberAliases') or {},
            'priorLinks': ed_meta.get('priorLinks') or {},
            'redistributionStatus': redist,
            'provisions': provisions_payload,
        }

    return editions


def published(baseline=False, jurisdiction_dir=None, expected_collections=None):
    base_dir = Path(jurisdiction_dir) if jurisdiction_dir else town
    expected_set = set(expected_collections) if expected_collections else set('gphz')
    data = {}
    for path in sorted(base_dir.glob('*/manifest.json')):
        manifest = json.loads(path.read_text(encoding='utf-8'))
        c = manifest['collection']
        if c in data or manifest['schema'] != 1:
            raise ValueError(f'Invalid manifest {path}')
        folder = path.parent
        head = manifest['head']
        history = []
        files = {f.stem: f for f in (folder / 'history').glob('*.json')}
        while head is not None:
            if head not in files:
                raise ValueError(f'Missing history event {head}')
            file = files.pop(head)
            raw = file.read_bytes()
            if hashlib.sha256(raw).hexdigest() != head:
                raise ValueError(f'Edited history event {head}')
            event = json.loads(raw)
            commit = _resolve_git_commit(file, root)
            history.append(dict(event, revision=head, commit=commit))
            head = event['base']
        if files:
            raise ValueError(f'Detached history in {folder}')
        chapters = {
            f.stem: json.loads(f.read_text(encoding='utf-8'))
            for f in (folder / 'structure').glob('*.json')
        }
        editions = _load_and_validate_editions(folder, manifest)
        if baseline:
            manifest['head'] = None
            chapters, history = {}, []
            editions = {
                k: {**v, 'provisions': None}
                for k, v in editions.items()
                if k == manifest['edition']
            }
        data[c] = dict(
            manifest,
            folder=folder.name,
            chapters=chapters,
            history=history[::-1],
            editions=editions,
        )
    if set(data) != expected_set:
        raise ValueError(f'Missing collection manifests: expected {sorted(expected_set)}, got {sorted(data)}')
    return json.dumps(data, ensure_ascii=True, separators=(',', ':')).replace('<', r'\u003c')
