# Migrating and Recovering Browser-Local Drafts

Before Milestone 1, Lex stored Structure drafts only in browser `localStorage` under the origin where edits were made (either GitHub Pages at `https://town-of-provincetown.github.io/lex/` or a downloaded `Lex.html` file). Because web browsers isolate `localStorage` by origin, the hosted Railway application (`https://lex-production-c2d88c83.up.railway.app`) cannot read drafts saved on `github.io` or `file://` directly.

This guide explains how staff export browser-local drafts, inspect backup keys, handle storage-disabled sessions, import into a signed-in Lex account, and resolve stale or missing citations without losing history.

---

## 1. Export from the public reader in WoodBlock

1. Open the browser profile and device where you originally edited Structure drafts, and navigate to:
   - `https://town-of-provincetown.github.io/woodblock/#/lex/catalog/export-drafts`
   - *(Alternatively, choose **Export drafts** at the foot of any Lex page. The old `Lex.html#export-drafts` link opens the same page.)*
2. Lex scans browser `localStorage` for all legacy draft formats:
   - `lex:editorial:v1:<collection>:<edition>:<sha>` (editorial event history and undo/redo chain)
   - `lex:editorial:v1:<collection>:<edition>:<sha>:previous` (prior-edition backup history)
   - `lex:groups:v1:<collection>:<edition>:<sha>` (legacy saved group snapshots)
   - `lex:structure:<edition>:g:4-2-1` (earliest § 4-2-1 Structure pilot key)
3. Enter an optional **Owner label** (e.g., your name) and click **Download JSON export** (saves `lex-drafts-export-YYYY-MM-DD.json`) or **Copy export JSON**.
4. **Safety guarantee:** Exporting is strictly read-only. Browser-local drafts remain intact in `localStorage` until you decide to clear them manually.

---

## 2. Recover from a Downloaded `Lex.html` File

If you edited drafts inside a downloaded copy of `Lex.html` opened directly from disk (`file://...`):
1. Open **that exact `Lex.html` file** in the **same browser** where you saved your edits (moving or renaming the file path can change a browser's `file://` storage partition).
2. Append `#export-drafts` to the address bar (or click **Export local drafts** from the top bar / Structure inspector).
3. Download `lex-drafts-export-YYYY-MM-DD.json` or copy the JSON payload.
4. Proceed to **Section 5 (Import into Your Signed-in Account)** on the Railway instance.

---

## 3. Inspect `:previous` Backup Keys

When a new source edition or published Structure revision superseded a local draft, older Lex builds moved the earlier event log into a `:previous` key (`lex:editorial:v1:<collection>:<edition>:<sha>:previous`).

- **Automatic inclusion:** `#export-drafts` automatically reads both the active `lex:editorial:v1:*` key and any `:previous` key, attaching the backup array as `previousEvents` in the `lex-draft-export/v1` archive. During `#import` preview, Lex reports both the main `editorial history event(s)` count and any `backup event(s)`.
- **Manual inspection (if needed):**
  1. Open Browser DevTools (`F12` or `Cmd+Opt+I`), open **Application** (Chrome/Edge) or **Storage** (Firefox/Safari) -> **Local Storage**.
  2. Filter keys by `lex:editorial:v1` or `:previous`.
  3. Copy the JSON value to inspect raw events (`base`, `type`, `parts`, `time`, `before`).
  4. If the active key is empty and only `:previous` holds your work, `#export-drafts` still discovers it and allows export.

---

## 4. Recover from Storage-Disabled Sessions

If a browser session ran in Private/Incognito mode or with `localStorage` blocked (indicated by Lex's storage warning banner):
- **Before closing the tab:**
  1. In `#structure`, open **Review for publication** and copy the prepared JSON batch as an emergency backup, **or** keep the tab open while exporting via `#export-drafts` if any keys were written earlier.
  2. Avoid reloading or closing the browser tab until your changes are copied out.
- **After moving to hosted Lex:**
  - Always sign in at `#account` on `https://lex-production-c2d88c83.up.railway.app` before editing. Signed-in edits autosave directly to PostgreSQL; if the network drops temporarily, pending edits are queued in an account-bound buffer (`lex:pending:<userId>:<documentId>`) and flushed automatically on reconnect or re-authentication.

---

## 5. Import into Your Signed-In Lex Account (`#import`)

1. Sign in to hosted Lex (`https://lex-production-c2d88c83.up.railway.app/#account`).
2. Navigate to **`#import`** (accessible from **Account**, **Drafts**, or **Export local drafts**).
3. Upload your `lex-drafts-export-YYYY-MM-DD.json` file, paste the JSON, or click **Load from this browser's storage** if importing from the same origin.
4. Click **Preview import** (`POST /api/imports/preview`). No database writes happen during preview. Review:
   - **Owner & origin** metadata
   - **Source edition** and collection title
   - **Valid group count** and **editorial history event count** (plus any `:previous` backup events)
   - **Warnings:** `Already imported` (duplicate protection by `importDigest`), `stale warning(s)`, or `Unsupported edition`
5. Choose the **Destination scope** (`Personal` or an authorized `Team` workspace where you hold `structural_editing`) and an optional **Draft title**.
6. Click **Confirm import** (`POST /api/imports/commit`) — or **Cancel** to abort with zero database changes.
   - Confirmed imports create private `documents` + `document_revisions` (`operation = 'import'`) preserving your history.
   - Importing **never** erases your original browser `localStorage` and **never** triggers public publication.

---

## 6. Resolve Stale or Missing Citations

During import preview, Lex validates every exported block tuple and citation against the server's `source_editions` and `provisions` tables:

| Preview Status | Cause | Resolution |
| --- | --- | --- |
| **Ready to import** | Edition matches and all block IDs/tuples match current extraction | Click **Confirm import** directly |
| **Already imported** | Identical `(user_id, import_digest, collection_code)` already exists in `draft_imports` | Open your existing draft from **`#drafts`** instead of re-importing |
| **Stale warning(s)** (`staleCitations`) | Published base SHA advanced or specific block IDs/tuples no longer align cleanly with the current edition | Inspect the listed block IDs and reasons in preview. Check **Confirm stale rebase** (`allowStaleRebase: true`) to import all surviving non-conflicting groups while preserving the full original `events` history in `editorial_events`, then re-apply any conflicting ranges in **`#structure`**. |
| **Unsupported edition** (`unsupportedEdition`) | Export references an unrecognized edition date or PDF SHA-256 checksum | Server rejects commit (`422`) to protect citation integrity. Keep the exported JSON open as a reference, open the current edition in **`#structure`**, and re-select the target provisions manually. |
