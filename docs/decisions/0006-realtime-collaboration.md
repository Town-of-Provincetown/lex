# 0006 · Causal RGA CRDT and WebSocket Synchronization for Regulatory Amendments

Accepted for Milestone 2 on December 14, 2026. Decisions [0001](0001-structure.md) through [0004](0004-repository-editorial-revisions.md) describe immutable municipal code presentation overlays and Git-backed public publication. Milestone 2 introduces workspace-private drafting of regulatory amendments (e.g., Town commentary and alternative wording on POST `555 CMR 3.00`), requiring simultaneous multi-editor convergence, offline resilience, per-user undo, and strict access revocation.

## Context

Editors and counsel in a workspace must be able to edit the same amendment draft concurrently—inserting, revising, deleting, and reordering regulatory provisions—without losing edits when two people type at the same offset, delete overlapping spans, or reconnect after a network drop.

At the same time, our runtime and governance constraints shape what synchronization mechanism fits cleanly:

1. **Zero-bundler frontend build**: `prototype/src/build.py` concatenates `READER_JS` directly into an inline `<script>` global scope in `shell.html` (producing both `prototype/index.html` and standalone `prototype/Lex.html`). There is no Vite/Webpack/ESM bundler step in the reader pipeline.
2. **PostgreSQL 18 durability and revision checkpoints**: Every amendment revision (`amendment_revisions`) must remain inspectable on the server as structured `provisions_snapshot_json` alongside a materialized `crdt_snapshot_json`, supporting REST API edits, anchored review threads/suggestions (`amendment_threads`, `amendment_suggestions`), DOCX tracked-changes generation, and Rule Lab staleness checks.
3. **Immediate authorization revocation**: Workspace membership removal, role downgrades (losing `amendment_drafting`), session logout, or account suspension must immediately terminate active editing connections and block subsequent writes.

## Decision

Adopt a **Causal RGA (Replicated Growable Array) Sequence CRDT per provision combined with a provision-list RGA and per-field LWW `(lamport, clientId)` registers**, synchronized over WebSockets (`ws`) with an HTTP `/ops` fallback, backed by an append-only PostgreSQL operation log (`amendment_collab_ops`) and materialized revision checkpoints (`amendment_revisions`).

### Data Model and Convergence Rules

1. **Character-level RGA per provision**:
   - Each character atom carries `{ id: [lamport, clientId, offset], afterId, ch, deleted, authorUserId, authorLabel }`.
   - Causal insertion places each atom after `afterId`; concurrent insertions sharing the same `afterId` tie-break deterministically by descending `(lamport, clientId, offset)` while skipping completed subtrees of higher-priority siblings so all replicas converge identically regardless of message delivery order.
   - Deletions (`text_delete`) mark `deleted = true` as tombstones rather than splicing array elements, preserving stable atom IDs for concurrent insertions, `text_restore` undo/redo, and review comment/suggestion anchoring (`start_atom_id`, `end_atom_id`).
   - If one editor concurrently inserts inside a span deleted by another editor (`afterId` tombstoned concurrently by a different client/user), the CRDT preserves the concurrent insertion and records `concurrent_overlap` in the provision's `conflictFlags`.

2. **Provision-level CRDT operations**:
   - `provision_insert`: Uses a provision-list RGA (`provisionOrder`) keyed by `provisionUid` and `afterProvisionUid` with deterministic `(lamport, clientId)` tie-breaking.
   - `provision_delete`: Tombstones the provision (`deleted = true`). If another editor concurrently applies `text_insert`/`text_delete` to that provision without having observed the deletion (or vice versa), the CRDT preserves the concurrent text atoms and flags `concurrent_delete_edit` on the provision for reviewer disposition.
   - `provision_reorder`: Uses a per-provision LWW `(lamport, clientId)` target-anchor register (`{ afterProvisionUid, parentUid, lamport, clientId }`), setting `flags.reordered = true` while preserving any concurrent `modified` or `inserted` status.
   - `provision_meta`: Uses per-field LWW `(lamport, clientId)` registers for `label`, `sectionNum`, `rationale`, and `authorityRefs`.

3. **Causal buffering, idempotency, and serialization**:
   - Every operation carries a globally unique `opId = "${clientId}:${seq}"`.
   - Clients buffer out-of-order operations whose causal parent (`afterId`, `targetId`, or `provisionUid`) has not yet arrived, draining them automatically once dependencies are applied.
   - On the server, both WebSocket `op` handlers and `POST /api/amendments/:draftId/ops` acquire `SELECT ... FROM amendment_drafts WHERE id = $1 FOR UPDATE` inside a transaction before computing `MAX(server_seq) + 1`, preventing `23505` sequence races.
   - Duplicate `opId` submissions return the recorded `serverSeq` idempotently (`op_ack` / HTTP `200`).
   - If an incoming operation references an unseen `afterId` / causal parent not present in the server room state, the server rejects it without assigning a `server_seq` and returns `{ type: 'error', code: 'RESYNC_REQUIRED', expectedServerSeq }`.

4. **Checkpoints, restart recovery, and REST unification**:
   - Accepted operations are persisted transactionally to `amendment_collab_ops`.
   - On server restart or room eviction, the room rehydrates on demand from the latest `amendment_revisions.crdt_snapshot_json` plus tail `amendment_collab_ops` (`server_seq > baseServerSeq`).
   - Explicit checkpoints (`POST /api/amendments/:draftId/checkpoint` or WS `checkpoint`) materialize `provisions_snapshot_json` and `crdt_snapshot_json` into a new `amendment_revisions` row.
   - REST mutations (`POST /revisions`, `POST /restore`, suggestion acceptance) run under `amendment_drafts ... FOR UPDATE`, update both `provisions_snapshot_json` and `crdt_snapshot_json`, supersede any active `revision_approvals` on the draft, relocate review anchors, and invoke `collabHub.broadcastSync(draftId)` so connected WebSocket clients remain unified with REST state.

5. **Per-user undo and offline queue**:
   - Each client tracks its own undo/redo stack of atom IDs authored or deleted by that `userId`. `undoUserEdit` emits inverse `text_delete` / `text_restore` operations exclusively for that user's atoms, never reverting another editor's concurrent text.
   - Unacknowledged local operations are queued in `localStorage` under `lex:collab:${userId}:${draftId}` and cleared on sign-out or account switch (`clearClientPrivateState`). On reconnect, the `hello` handshake replays missed server ops (`server_seq > lastServerSeq`) before flushing queued client ops.

6. **WebSocket security and immediate revocation**:
   - Upgrade requests on `/ws/amendments/:draftId` validate the `Origin` header, authenticate the signed `lex_session` cookie against PostgreSQL `sessions` and `users` (`401` on invalid/expired/disabled), and verify `workspace_memberships` (`403` for non-members; read-only for `reader`/`reviewer`).
   - Every incoming write operation re-verifies active session and `amendment_drafting` capability.
   - `workspace-service` (`removeMember`, `updateMember`) and `auth-service` (`logoutSession`, `confirmRecovery`, `adminUpdateUser`) emit immediate revocation events (`collabHub.revokeUserWorkspace`, `collabHub.revokeSession`, `collabHub.revokeUser`), which send `{ type: 'error', code: 'ACCESS_REVOKED' }`, terminate active sockets with close code `4003`, halt outbound broadcasts, and reject any further operations.

## Alternatives Considered

- **Turn-taking / advisory provision locks**: Simple to implement, but blocks co-editors on the same section, breaks down during offline edits or dropped connections (stale locks), and violates concurrent editing goals.
- **Yjs (`yjs` + `y-websocket`)**: Mature CRDT library, but relies on binary `Uint8Array` updates and module bundling, complicating `prototype/src/build.py`'s bundler-free inline `<script>` architecture and requiring extra decoding layers to inspect/anchor per-provision snapshots, review offsets, and DOCX redlines inside PostgreSQL transactions.
- **Pure server-side Operational Transformation (OT)**: Avoids CRDT tombstones, but transforming character offsets across concurrent multi-provision reorders, provision tombstones, and REST snapshot revisions is fragile and notoriously error-prone during offline reconnects.

## Consequences

- `server/lib/collab-crdt.js` and `prototype/src/collab-crdt.js` implement the identical pure-JS UMD/IIFE Causal RGA engine with zero external CRDT runtime dependencies (`ws` is the only runtime dependency on the server).
- Tombstone growth is bounded at each revision checkpoint or compacted cleanly when creating clean snapshots while keeping active revision anchors intact.
- All M1 static reader invariants remain untouched: anonymous users never open WebSockets or allocate CRDT state.
