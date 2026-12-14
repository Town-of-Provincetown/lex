const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const srcDir = __dirname;
const repoRoot = path.resolve(srcDir, '../..');
const pin = JSON.parse(fs.readFileSync(path.join(srcDir, 'catalog-pin.json'), 'utf8'));

assert.equal(pin.schema_version, 1);
assert.equal(pin.consumer, 'lex');
assert.equal(pin.release_version, 'v1.0.0');
assert.equal(pin.canonical_edition, '2026-12-14.1');

const expectedIds = [
  'law.source-editions',
  'law.bylaws-general',
  'law.bylaws-zoning',
  'law.regs-harbor',
  'law.regs-parking',
];
assert.deepEqual(
  pin.reads.map((r) => r.id),
  expectedIds
);
for (const r of pin.reads) {
  assert.equal(r.edition, '2026-12-14.1');
}

const sums = fs
  .readFileSync(path.join(srcDir, 'SHA256SUMS'), 'utf8')
  .trim()
  .split('\n')
  .map((line) => line.split(/\s+/));

const byCode = Object.fromEntries(
  pin.reads.filter((r) => r.collection_code).map((r) => [r.collection_code, r])
);

for (const [idx, code] of ['g', 'p', 'h', 'z'].entries()) {
  const [sha, name] = sums[idx];
  const rec = byCode[code];
  assert.equal(sha, rec.pdf_sha256, `SHA256SUMS mismatch for ${code}`);
  assert.equal(name, rec.filename, `Filename mismatch for ${code}`);
  assert.equal(rec.effective_date, null, `Effective date must remain null for ${code}`);
  assert.equal(rec.effective_date_status, 'unverified');

  const manifestPath = path.join(repoRoot, 'jurisdictions/provincetown', rec.collection_folder, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.collection, code);
  assert.equal(manifest.edition, rec.cover_revision);
  assert.equal(manifest.checksum, rec.pdf_sha256);
}

const builtHtml = fs.readFileSync(path.join(srcDir, '../Lex.html'), 'utf8');
for (const rec of Object.values(byCode)) {
  assert.ok(builtHtml.includes(rec.pdf_sha256), `Lex.html missing source hash for ${rec.collection_code}`);
}

console.log('PASS catalog-pin verification for v1.0.0 (2026-12-14.1)');
