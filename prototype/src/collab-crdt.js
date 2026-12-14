(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.LexCollabCrdt = api.LexCollabCrdt;
    root.LexCollabClient = api.LexCollabClient;
    root.connectCollab = api.connectCollab;
    root.disconnectCollab = api.disconnectCollab;
    root.sendPresence = api.sendPresence;
    root.applyLocalTextEdit = api.applyLocalTextEdit;
    root.undoUserEdit = api.undoUserEdit;
    root.redoUserEdit = api.redoUserEdit;
    root.clearUserCollabStorage = api.clearUserCollabStorage;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  function cloneJson(v) {
    if (v === null || v === undefined) return v;
    return JSON.parse(JSON.stringify(v));
  }

  function normalizeAtomId(id) {
    if (id === null || id === undefined || id === 'ROOT') return null;
    if (Array.isArray(id)) {
      return [Number(id[0]) || 0, String(id[1] || ''), Number(id[2]) || 0];
    }
    if (typeof id === 'string') {
      const parts = id.split(':');
      if (parts.length >= 3) {
        const lamport = Number(parts[0]) || 0;
        const offset = Number(parts[parts.length - 1]) || 0;
        const clientId = parts.slice(1, -1).join(':');
        return [lamport, clientId, offset];
      }
    }
    return null;
  }

  function atomIdKey(id) {
    const norm = normalizeAtomId(id);
    if (!norm) return 'ROOT';
    return `${norm[0]}:${norm[1]}:${norm[2]}`;
  }

  function parseOpId(opId) {
    if (typeof opId !== 'string' || !opId) return null;
    const idx = opId.lastIndexOf(':');
    if (idx <= 0) return null;
    const clientId = opId.slice(0, idx);
    const seq = Number(opId.slice(idx + 1));
    if (!Number.isFinite(seq)) return null;
    return { clientId, seq };
  }

  function compareRgaId(a, b) {
    const na = normalizeAtomId(a);
    const nb = normalizeAtomId(b);
    if (!na && !nb) return 0;
    if (!na) return -1;
    if (!nb) return 1;
    if (na[0] !== nb[0]) return na[0] > nb[0] ? 1 : -1;
    if (na[1] !== nb[1]) return na[1] > nb[1] ? 1 : -1;
    if (na[2] !== nb[2]) return na[2] > nb[2] ? 1 : -1;
    return 0;
  }

  function compareLww(aLamport, aClientId, bLamport, bClientId) {
    const al = Number(aLamport) || 0;
    const bl = Number(bLamport) || 0;
    if (al !== bl) return al > bl ? 1 : -1;
    const ac = String(aClientId || '');
    const bc = String(bClientId || '');
    if (ac !== bc) return ac > bc ? 1 : -1;
    return 0;
  }

  function hasObservedOp(observerOp, targetOpId, targetLamport, targetServerSeq) {
    if (!observerOp) return false;
    if (observerOp.deps && typeof observerOp.deps === 'object') {
      if (Array.isArray(observerOp.deps)) {
        if (targetOpId && observerOp.deps.includes(targetOpId)) return true;
        return false;
      }
      if (targetOpId) {
        const parsed = parseOpId(targetOpId);
        if (parsed && Number(observerOp.deps[parsed.clientId] || 0) >= parsed.seq) {
          return true;
        }
      }
      return false;
    }
    if (
      typeof observerOp.baseServerSeq === 'number' &&
      typeof targetServerSeq === 'number'
    ) {
      return observerOp.baseServerSeq >= targetServerSeq;
    }
    if (typeof targetLamport === 'number' && typeof observerOp.lamport === 'number') {
      return false;
    }
    return false;
  }

  function addConflictFlag(prov, flag) {
    if (!prov.conflictFlags) prov.conflictFlags = [];
    if (!prov.conflictFlags.includes(flag)) {
      prov.conflictFlags.push(flag);
      prov.conflictFlags.sort();
    }
  }

  function buildAtomMap(atoms) {
    const map = new Map();
    for (let i = 0; i < atoms.length; i += 1) {
      map.set(atomIdKey(atoms[i].id), atoms[i]);
    }
    return map;
  }

  function insertAtomRga(prov, newAtom) {
    const key = atomIdKey(newAtom.id);
    if (prov.atomMap.has(key)) return false;
    const afterKey = atomIdKey(newAtom.afterId);
    let startIdx = 0;
    if (afterKey !== 'ROOT') {
      const pIdx = prov.atoms.findIndex((a) => atomIdKey(a.id) === afterKey);
      if (pIdx === -1) throw new Error(`Missing causal parent atom ${afterKey}`);
      startIdx = pIdx + 1;
    }

    const skipSet = new Set();
    let insertIdx = startIdx;
    while (insertIdx < prov.atoms.length) {
      const cur = prov.atoms[insertIdx];
      const curAfterKey = atomIdKey(cur.afterId);
      if (skipSet.has(curAfterKey)) {
        skipSet.add(atomIdKey(cur.id));
        insertIdx += 1;
        continue;
      }
      if (curAfterKey === afterKey) {
        if (compareRgaId(cur.id, newAtom.id) > 0) {
          skipSet.add(atomIdKey(cur.id));
          insertIdx += 1;
          continue;
        }
        break;
      }
      break;
    }

    prov.atoms.splice(insertIdx, 0, newAtom);
    prov.atomMap.set(key, newAtom);
    return true;
  }

  function insertProvisionNodeRga(state, newNode) {
    const uid = newNode.provisionUid;
    if (state.provisionNodeMap.has(uid)) return false;
    const afterUid = newNode.afterProvisionUid || null;
    let startIdx = 0;
    if (afterUid !== null) {
      const pIdx = state.provisionOrder.findIndex((n) => n.provisionUid === afterUid);
      if (pIdx === -1) throw new Error(`Missing causal parent provision ${afterUid}`);
      startIdx = pIdx + 1;
    }

    const skipSet = new Set();
    let insertIdx = startIdx;
    while (insertIdx < state.provisionOrder.length) {
      const cur = state.provisionOrder[insertIdx];
      const curAfter = cur.afterProvisionUid || null;
      if (curAfter !== null && skipSet.has(curAfter)) {
        skipSet.add(cur.provisionUid);
        insertIdx += 1;
        continue;
      }
      if (curAfter === afterUid) {
        if (compareRgaId(cur.id, newNode.id) > 0) {
          skipSet.add(cur.provisionUid);
          insertIdx += 1;
          continue;
        }
        break;
      }
      break;
    }

    state.provisionOrder.splice(insertIdx, 0, newNode);
    state.provisionNodeMap.set(uid, newNode);
    return true;
  }

  function createEmptyProvisionEntry(opts) {
    const atoms = [];
    const client = opts.seedClientId || `seed:${opts.provisionUid}`;
    const seedLamport = opts.seedLamport || 0;
    const str = String(opts.text ?? '');
    for (let i = 0; i < str.length; i += 1) {
      atoms.push({
        id: [seedLamport, client, i],
        afterId: i === 0 ? null : [seedLamport, client, i - 1],
        ch: str[i],
        deleted: false,
        authorUserId: null,
        authorClientId: client,
        authorLabel: 'baseline',
      });
    }
    return {
      provisionUid: opts.provisionUid,
      baselineAnchorKey: opts.baselineAnchorKey ?? null,
      sectionNum: opts.sectionNum || '',
      label: opts.label || '',
      parentUid: opts.parentUid ?? null,
      depth: Number.isInteger(opts.depth) ? opts.depth : 0,
      baselineOrdinal: opts.baselineOrdinal ?? null,
      baselineText: opts.baselineText ?? null,
      status: opts.status || 'unchanged',
      rationale: opts.rationale || '',
      authorityRefs: Array.isArray(opts.authorityRefs) ? cloneJson(opts.authorityRefs) : [],
      flags: {
        renumbered: Boolean(opts.flags && opts.flags.renumbered),
        reordered: Boolean(opts.flags && opts.flags.reordered),
        referenceChanged: Boolean(opts.flags && opts.flags.referenceChanged),
        affectedRefs: Array.isArray(opts.flags && opts.flags.affectedRefs)
          ? cloneJson(opts.flags.affectedRefs)
          : [],
      },
      conflictFlags: Array.isArray(opts.conflictFlags) ? [...opts.conflictFlags] : [],
      reorderLww: null,
      metaLww: {},
      lastTextEditByClient: {},
      atoms,
      atomMap: buildAtomMap(atoms),
    };
  }

  function createCrdtStateFromProvisions(provisions = [], baseServerSeq = 0) {
    const state = {
      version: 1,
      baseServerSeq: Number(baseServerSeq) || 0,
      lastServerSeq: Number(baseServerSeq) || 0,
      lamport: 0,
      appliedOpIds: new Set(),
      clientClock: {},
      pendingOps: [],
      provisionOrder: [],
      provisionNodeMap: new Map(),
      provisions: {},
    };

    for (let idx = 0; idx < provisions.length; idx += 1) {
      const p = provisions[idx];
      const uid = p.provisionUid;
      const prevUid = idx === 0 ? null : provisions[idx - 1].provisionUid;
      const node = {
        provisionUid: uid,
        afterProvisionUid: prevUid,
        id: [0, 'seed', idx],
        deleted: p.status === 'deleted',
        deletedLamport: null,
        deletedByUserId: null,
        deletedByClientId: null,
        deletedOpId: null,
        deletedServerSeq: null,
      };
      state.provisionOrder.push(node);
      state.provisionNodeMap.set(uid, node);
      state.provisions[uid] = createEmptyProvisionEntry({
        provisionUid: uid,
        baselineAnchorKey: p.baselineAnchorKey ?? null,
        sectionNum: p.sectionNum || '',
        label: p.label || '',
        parentUid: p.parentUid ?? null,
        depth: Number.isInteger(p.depth) ? p.depth : 0,
        baselineOrdinal: Number.isInteger(p.baselineOrdinal) ? p.baselineOrdinal : idx,
        baselineText: p.baselineText !== undefined ? p.baselineText : (p.baselineAnchorKey ? p.text : null),
        text: p.text || '',
        status: p.status || 'unchanged',
        rationale: p.rationale || '',
        authorityRefs: p.authorityRefs || [],
        flags: p.flags || {},
        conflictFlags: p.conflictFlags || [],
      });
    }

    return state;
  }

  function deserializeCrdtState(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') {
      return createCrdtStateFromProvisions([], 0);
    }
    const state = {
      version: 1,
      baseServerSeq: Number(snapshot.baseServerSeq) || 0,
      lastServerSeq: Number(snapshot.lastServerSeq) || Number(snapshot.baseServerSeq) || 0,
      lamport: Number(snapshot.lamport) || 0,
      appliedOpIds: new Set(Array.isArray(snapshot.appliedOpIds) ? snapshot.appliedOpIds : []),
      clientClock: { ...(snapshot.clientClock || {}) },
      pendingOps: [],
      provisionOrder: Array.isArray(snapshot.provisionOrder)
        ? snapshot.provisionOrder.map((n) => ({ ...n }))
        : [],
      provisionNodeMap: new Map(),
      provisions: {},
    };
    for (const node of state.provisionOrder) {
      state.provisionNodeMap.set(node.provisionUid, node);
    }
    for (const [uid, raw] of Object.entries(snapshot.provisions || {})) {
      const atoms = Array.isArray(raw.atoms)
        ? raw.atoms.map((a) => ({
            id: normalizeAtomId(a.id),
            afterId: normalizeAtomId(a.afterId),
            ch: String(a.ch ?? ''),
            deleted: Boolean(a.deleted),
            authorUserId: a.authorUserId ?? null,
            authorClientId: a.authorClientId ?? null,
            authorLabel: a.authorLabel ?? '',
            authorOpId: a.authorOpId ?? null,
            authorLamport: a.authorLamport ?? null,
            authorServerSeq: a.authorServerSeq ?? null,
            authorBaseServerSeq: a.authorBaseServerSeq ?? null,
            authorDeps: a.authorDeps ? cloneJson(a.authorDeps) : null,
            deletedLamport: a.deletedLamport ?? null,
            deletedByUserId: a.deletedByUserId ?? null,
            deletedByClientId: a.deletedByClientId ?? null,
            deletedOpId: a.deletedOpId ?? null,
            deletedServerSeq: a.deletedServerSeq ?? null,
          }))
        : [];
      state.provisions[uid] = {
        provisionUid: raw.provisionUid || uid,
        baselineAnchorKey: raw.baselineAnchorKey ?? null,
        sectionNum: raw.sectionNum || '',
        label: raw.label || '',
        parentUid: raw.parentUid ?? null,
        depth: Number.isInteger(raw.depth) ? raw.depth : 0,
        baselineOrdinal: raw.baselineOrdinal ?? null,
        baselineText: raw.baselineText ?? null,
        status: raw.status || 'unchanged',
        rationale: raw.rationale || '',
        authorityRefs: Array.isArray(raw.authorityRefs) ? cloneJson(raw.authorityRefs) : [],
        flags: {
          renumbered: Boolean(raw.flags && raw.flags.renumbered),
          reordered: Boolean(raw.flags && raw.flags.reordered),
          referenceChanged: Boolean(raw.flags && raw.flags.referenceChanged),
          affectedRefs: Array.isArray(raw.flags && raw.flags.affectedRefs)
            ? cloneJson(raw.flags.affectedRefs)
            : [],
        },
        conflictFlags: Array.isArray(raw.conflictFlags) ? [...raw.conflictFlags] : [],
        reorderLww: raw.reorderLww ? { ...raw.reorderLww } : null,
        metaLww: raw.metaLww ? cloneJson(raw.metaLww) : {},
        lastTextEditByClient: raw.lastTextEditByClient ? cloneJson(raw.lastTextEditByClient) : {},
        atoms,
        atomMap: buildAtomMap(atoms),
      };
    }
    return state;
  }

  function extractTargetIds(payload) {
    if (!payload || typeof payload !== 'object') return [];
    if (Array.isArray(payload.targetIds)) {
      return payload.targetIds.map(normalizeAtomId).filter(Boolean);
    }
    if (payload.targetId !== undefined) {
      const norm = normalizeAtomId(payload.targetId);
      return norm ? [norm] : [];
    }
    return [];
  }

  function isOpCausallyReady(state, op) {
    if (!op || !op.opType) return false;
    const payload = op.payload || {};
    const uid = op.provisionUid;

    if (op.opType === 'provision_insert') {
      const afterUid = payload.afterProvisionUid ?? null;
      if (afterUid !== null && !state.provisionNodeMap.has(afterUid)) return false;
      return Boolean(uid);
    }
    if (!uid || !state.provisionNodeMap.has(uid) || !state.provisions[uid]) return false;
    if (op.opType === 'provision_reorder') {
      const afterUid = payload.afterProvisionUid ?? null;
      if (afterUid !== null && !state.provisionNodeMap.has(afterUid)) return false;
      return true;
    }
    if (op.opType === 'provision_delete' || op.opType === 'provision_meta') return true;

    const prov = state.provisions[uid];
    if (op.opType === 'text_insert') {
      const afterNorm = normalizeAtomId(payload.afterId);
      if (afterNorm !== null && !prov.atomMap.has(atomIdKey(afterNorm))) return false;
      return true;
    }
    if (op.opType === 'text_delete' || op.opType === 'text_restore') {
      const targets = extractTargetIds(payload);
      if (targets.length === 0) return false;
      for (const tid of targets) {
        if (!prov.atomMap.has(atomIdKey(tid))) return false;
      }
      return true;
    }
    return false;
  }

  function applySingleReadyOp(state, op) {
    const payload = op.payload || {};
    const uid = op.provisionUid;
    const lamport = Number(op.lamport) || 0;
    const clientId = String(op.clientId || (parseOpId(op.opId) && parseOpId(op.opId).clientId) || '');
    const actorUserId = op.actorUserId || null;
    const actorLabel = op.actorLabel || '';
    const opId = op.opId || null;
    const serverSeq = typeof op.serverSeq === 'number' ? op.serverSeq : null;

    if (op.opType === 'provision_insert') {
      const rawId = payload.id ? normalizeAtomId(payload.id) : [lamport, clientId, 0];
      const node = {
        provisionUid: uid,
        afterProvisionUid: payload.afterProvisionUid ?? null,
        id: rawId,
        deleted: false,
        deletedLamport: null,
        deletedByUserId: null,
        deletedByClientId: null,
        deletedOpId: null,
        deletedServerSeq: null,
      };
      insertProvisionNodeRga(state, node);
      if (!state.provisions[uid]) {
        state.provisions[uid] = createEmptyProvisionEntry({
          provisionUid: uid,
          baselineAnchorKey: null,
          sectionNum: payload.sectionNum || '',
          label: payload.label || '',
          parentUid: payload.parentUid ?? null,
          depth: Number.isInteger(payload.depth) ? payload.depth : 0,
          baselineOrdinal: null,
          baselineText: null,
          text: payload.text || '',
          status: 'inserted',
          rationale: payload.rationale || '',
          authorityRefs: payload.authorityRefs || [],
          seedClientId: clientId || `ins:${uid}`,
          seedLamport: lamport,
        });
      }
      return state.provisions[uid];
    }

    const node = state.provisionNodeMap.get(uid);
    const prov = state.provisions[uid];

    if (op.opType === 'provision_delete') {
      if (!node.deleted) {
        node.deleted = true;
        node.deletedLamport = lamport;
        node.deletedByUserId = actorUserId;
        node.deletedByClientId = clientId;
        node.deletedOpId = opId;
        node.deletedServerSeq = serverSeq;
      }
      prov.status = 'deleted';
      if (payload.rationale !== undefined) prov.rationale = String(payload.rationale || '');
      if (Array.isArray(payload.authorityRefs)) prov.authorityRefs = cloneJson(payload.authorityRefs);
      for (const [editClient, info] of Object.entries(prov.lastTextEditByClient || {})) {
        if (editClient !== clientId && !hasObservedOp(op, info.opId, info.lamport, info.serverSeq)) {
          addConflictFlag(prov, 'concurrent_delete_edit');
        }
      }
      return prov;
    }

    if (op.opType === 'provision_reorder') {
      const existing = prov.reorderLww;
      if (!existing || compareLww(lamport, clientId, existing.lamport, existing.clientId) > 0) {
        prov.reorderLww = {
          lamport,
          clientId,
          afterProvisionUid: payload.afterProvisionUid !== undefined ? payload.afterProvisionUid : null,
          parentUid: payload.parentUid !== undefined ? payload.parentUid : prov.parentUid,
        };
        if (payload.parentUid !== undefined) prov.parentUid = payload.parentUid;
      }
      prov.flags.reordered = true;
      if (prov.status === 'unchanged') prov.status = 'reordered';
      return prov;
    }

    if (op.opType === 'provision_meta') {
      const fields = payload.fields && typeof payload.fields === 'object' ? payload.fields : payload;
      for (const field of ['label', 'sectionNum', 'rationale', 'authorityRefs', 'parentUid']) {
        if (fields[field] === undefined) continue;
        const curMeta = prov.metaLww[field];
        if (!curMeta || compareLww(lamport, clientId, curMeta.lamport, curMeta.clientId) > 0) {
          const val = cloneJson(fields[field]);
          prov.metaLww[field] = { lamport, clientId, value: val };
          prov[field] = val;
        }
      }
      if (prov.status === 'unchanged' && (fields.label !== undefined || fields.sectionNum !== undefined)) {
        prov.status = 'modified';
      }
      return prov;
    }

    if (op.opType === 'text_insert') {
      const chars = typeof payload.text === 'string' ? Array.from(payload.text) : [String(payload.ch ?? '')];
      const baseId = normalizeAtomId(payload.id) || [lamport, clientId, 0];
      let prevAfter = normalizeAtomId(payload.afterId);

      if (
        node.deleted &&
        node.deletedByClientId !== clientId &&
        !hasObservedOp(op, node.deletedOpId, node.deletedLamport, node.deletedServerSeq)
      ) {
        addConflictFlag(prov, 'concurrent_delete_edit');
      }

      if (prevAfter !== null) {
        const afterAtom = prov.atomMap.get(atomIdKey(prevAfter));
        if (
          afterAtom &&
          afterAtom.deleted &&
          afterAtom.deletedByClientId &&
          afterAtom.deletedByClientId !== clientId &&
          !hasObservedOp(op, afterAtom.deletedOpId, afterAtom.deletedLamport, afterAtom.deletedServerSeq)
        ) {
          addConflictFlag(prov, 'concurrent_overlap');
        }
      }

      for (let i = 0; i < chars.length; i += 1) {
        const atomId = [baseId[0], baseId[1], baseId[2] + i];
        insertAtomRga(prov, {
          id: atomId,
          afterId: prevAfter,
          ch: chars[i],
          deleted: false,
          authorUserId: actorUserId,
          authorClientId: clientId,
          authorLabel: actorLabel,
          authorOpId: opId,
          authorLamport: lamport,
          authorServerSeq: serverSeq,
          authorBaseServerSeq: op.baseServerSeq,
          authorDeps: op.deps ? cloneJson(op.deps) : null,
        });
        prevAfter = atomId;
      }

      prov.lastTextEditByClient[clientId] = { lamport, serverSeq, opId, userId: actorUserId };
      if (prov.status === 'unchanged') prov.status = 'modified';
      return prov;
    }

    if (op.opType === 'text_delete') {
      const targets = extractTargetIds(payload);
      if (
        node.deleted &&
        node.deletedByClientId !== clientId &&
        !hasObservedOp(op, node.deletedOpId, node.deletedLamport, node.deletedServerSeq)
      ) {
        addConflictFlag(prov, 'concurrent_delete_edit');
      }

      const targetKeySet = new Set(targets.map(atomIdKey));
      for (const tid of targets) {
        const atom = prov.atomMap.get(atomIdKey(tid));
        if (!atom) continue;
        if (atom.deleted) {
          if (
            atom.deletedByClientId &&
            atom.deletedByClientId !== clientId &&
            !hasObservedOp(op, atom.deletedOpId, atom.deletedLamport, atom.deletedServerSeq)
          ) {
            addConflictFlag(prov, 'concurrent_overlap');
          }
        } else {
          atom.deleted = true;
          atom.deletedLamport = lamport;
          atom.deletedByUserId = actorUserId;
          atom.deletedByClientId = clientId;
          atom.deletedOpId = opId;
          atom.deletedServerSeq = serverSeq;
        }
      }

      for (const candidate of prov.atoms) {
        if (candidate.deleted || !candidate.afterId) continue;
        const aKey = atomIdKey(candidate.afterId);
        if (
          targetKeySet.has(aKey) &&
          candidate.authorClientId &&
          candidate.authorClientId !== clientId &&
          !hasObservedOp(
            {
              deps: candidate.authorDeps,
              baseServerSeq: candidate.authorBaseServerSeq,
              lamport: candidate.authorLamport,
            },
            opId,
            lamport,
            serverSeq
          ) &&
          !hasObservedOp(op, candidate.authorOpId, candidate.authorLamport, candidate.authorServerSeq)
        ) {
          addConflictFlag(prov, 'concurrent_overlap');
        }
      }

      prov.lastTextEditByClient[clientId] = { lamport, serverSeq, opId, userId: actorUserId };
      if (prov.status === 'unchanged') prov.status = 'modified';
      return prov;
    }

    if (op.opType === 'text_restore') {
      const targets = extractTargetIds(payload);
      for (const tid of targets) {
        const atom = prov.atomMap.get(atomIdKey(tid));
        if (!atom) continue;
        atom.deleted = false;
        atom.deletedLamport = null;
        atom.deletedByUserId = null;
        atom.deletedByClientId = null;
        atom.deletedOpId = null;
        atom.deletedServerSeq = null;
      }
      prov.lastTextEditByClient[clientId] = { lamport, serverSeq, opId, userId: actorUserId };
      return prov;
    }

    return prov;
  }

  function applyOp(state, op) {
    if (!op || typeof op !== 'object') return { applied: false, error: 'Invalid op', state };
    const opId = op.opId || null;
    if (opId && state.appliedOpIds.has(opId)) {
      return { applied: false, duplicate: true, state };
    }
    if (!isOpCausallyReady(state, op)) {
      if (!opId || !state.pendingOps.some((p) => p.opId === opId)) {
        state.pendingOps.push(op);
      }
      return { applied: false, buffered: true, reason: 'RESYNC_REQUIRED', state };
    }

    const appliedOps = [];
    function runOne(curOp) {
      if (curOp.opId && state.appliedOpIds.has(curOp.opId)) return;
      const prov = applySingleReadyOp(state, curOp);
      if (curOp.opId) {
        state.appliedOpIds.add(curOp.opId);
        const parsed = parseOpId(curOp.opId);
        if (parsed) {
          state.clientClock[parsed.clientId] = Math.max(
            state.clientClock[parsed.clientId] || 0,
            parsed.seq
          );
        }
      }
      if (typeof curOp.lamport === 'number') state.lamport = Math.max(state.lamport || 0, curOp.lamport);
      if (typeof curOp.serverSeq === 'number') {
        state.lastServerSeq = Math.max(state.lastServerSeq || 0, curOp.serverSeq);
      }
      appliedOps.push({ op: curOp, provision: prov });
    }

    runOne(op);
    let progressed = true;
    while (progressed && state.pendingOps.length > 0) {
      progressed = false;
      for (let i = 0; i < state.pendingOps.length; i += 1) {
        const candidate = state.pendingOps[i];
        if (isOpCausallyReady(state, candidate)) {
          state.pendingOps.splice(i, 1);
          runOne(candidate);
          progressed = true;
          break;
        }
      }
    }

    const primaryProv = appliedOps.length > 0 ? appliedOps[0].provision : null;
    return {
      applied: true,
      appliedCount: appliedOps.length,
      conflictFlags: primaryProv ? [...(primaryProv.conflictFlags || [])] : [],
      state,
    };
  }

  function materializeProvisionText(prov) {
    if (!prov || !Array.isArray(prov.atoms)) return '';
    let out = '';
    for (const a of prov.atoms) {
      if (!a.deleted) out += a.ch;
    }
    return out;
  }

  function getVisibleAtoms(prov) {
    if (!prov || !Array.isArray(prov.atoms)) return [];
    return prov.atoms.filter((a) => !a.deleted);
  }

  function computeOrderedNodes(state) {
    const ordered = state.provisionOrder.map((n) => n.provisionUid);
    const reorders = [];
    for (const uid of ordered) {
      const prov = state.provisions[uid];
      if (prov && prov.reorderLww) {
        reorders.push({
          uid,
          lamport: prov.reorderLww.lamport,
          clientId: prov.reorderLww.clientId,
          afterProvisionUid: prov.reorderLww.afterProvisionUid ?? null,
        });
      }
    }
    reorders.sort((a, b) => compareLww(a.lamport, a.clientId, b.lamport, b.clientId));
    for (const r of reorders) {
      const curIdx = ordered.indexOf(r.uid);
      if (curIdx === -1) continue;
      ordered.splice(curIdx, 1);
      if (r.afterProvisionUid === null) {
        ordered.unshift(r.uid);
      } else {
        const afterIdx = ordered.indexOf(r.afterProvisionUid);
        if (afterIdx === -1) ordered.push(r.uid);
        else ordered.splice(afterIdx + 1, 0, r.uid);
      }
    }
    return ordered;
  }

  function materializeProvisions(state) {
    const orderedUids = computeOrderedNodes(state);
    const result = [];
    for (let idx = 0; idx < orderedUids.length; idx += 1) {
      const uid = orderedUids[idx];
      const node = state.provisionNodeMap.get(uid);
      const prov = state.provisions[uid];
      if (!prov || !node) continue;

      const text = node.deleted && prov.baselineText !== null
        ? prov.baselineText
        : materializeProvisionText(prov);
      let status = prov.status;
      if (node.deleted) status = 'deleted';
      else if (prov.baselineAnchorKey === null) status = 'inserted';
      else if (prov.baselineText !== null && text !== prov.baselineText) status = 'modified';
      else if (prov.flags && prov.flags.reordered && status === 'unchanged') status = 'reordered';

      result.push({
        provisionUid: prov.provisionUid,
        baselineAnchorKey: prov.baselineAnchorKey,
        sectionNum: prov.sectionNum,
        label: prov.label,
        parentUid: prov.parentUid,
        depth: prov.depth,
        ordinal: idx,
        text,
        status,
        rationale: prov.rationale || '',
        authorityRefs: cloneJson(prov.authorityRefs || []),
        flags: {
          renumbered: Boolean(prov.flags && prov.flags.renumbered),
          reordered: Boolean(prov.flags && prov.flags.reordered),
          referenceChanged: Boolean(prov.flags && prov.flags.referenceChanged),
          affectedRefs: cloneJson((prov.flags && prov.flags.affectedRefs) || []),
        },
        conflictFlags: [...(prov.conflictFlags || [])],
      });
    }
    return result;
  }

  function buildTextEditOps(state, { provisionUid, newText, clientId, userId, actorLabel }) {
    const prov = state.provisions[provisionUid];
    if (!prov) throw new Error(`Unknown provisionUid ${provisionUid}`);
    const visible = getVisibleAtoms(prov);
    const oldText = visible.map((a) => a.ch).join('');
    const nextText = String(newText ?? '');
    if (oldText === nextText) return [];

    let prefix = 0;
    const minLen = Math.min(oldText.length, nextText.length);
    while (prefix < minLen && oldText[prefix] === nextText[prefix]) prefix += 1;

    let suffix = 0;
    while (
      suffix < minLen - prefix &&
      oldText[oldText.length - 1 - suffix] === nextText[nextText.length - 1 - suffix]
    ) {
      suffix += 1;
    }

    const ops = [];
    const deletedSlice = visible.slice(prefix, visible.length - suffix);
    const insertedText = nextText.slice(prefix, nextText.length - suffix);

    function nextSeqAndLamport() {
      const seq = (state.clientClock[clientId] || 0) + 1;
      state.clientClock[clientId] = seq;
      state.lamport = (state.lamport || 0) + 1;
      return { seq, lamport: state.lamport, opId: `${clientId}:${seq}` };
    }

    if (deletedSlice.length > 0) {
      const { lamport, opId } = nextSeqAndLamport();
      ops.push({
        opId,
        clientId,
        actorUserId: userId,
        actorLabel,
        lamport,
        baseServerSeq: state.lastServerSeq || 0,
        deps: { ...(state.clientClock || {}) },
        opType: 'text_delete',
        provisionUid,
        payload: { targetIds: deletedSlice.map((a) => a.id) },
      });
    }

    if (insertedText.length > 0) {
      const afterAtom = prefix > 0 ? visible[prefix - 1] : null;
      const { lamport, opId } = nextSeqAndLamport();
      ops.push({
        opId,
        clientId,
        actorUserId: userId,
        actorLabel,
        lamport,
        baseServerSeq: state.lastServerSeq || 0,
        deps: { ...(state.clientClock || {}) },
        opType: 'text_insert',
        provisionUid,
        payload: {
          id: [lamport, clientId, 0],
          afterId: afterAtom ? afterAtom.id : null,
          text: insertedText,
        },
      });
    }

    return ops;
  }

  function createUndoTracker(userId) {
    const undoStack = [];
    const redoStack = [];

    function recordAppliedOp(op) {
      if (!op || op.actorUserId !== userId) return;
      if (op.opType === 'text_insert') {
        const chars = typeof op.payload?.text === 'string' ? op.payload.text.length : 1;
        const base = normalizeAtomId(op.payload?.id);
        if (!base) return;
        const atomIds = [];
        for (let i = 0; i < chars; i += 1) {
          atomIds.push([base[0], base[1], base[2] + i]);
        }
        undoStack.push({ kind: 'insert', provisionUid: op.provisionUid, atomIds });
        redoStack.length = 0;
      } else if (op.opType === 'text_delete') {
        const atomIds = extractTargetIds(op.payload);
        if (atomIds.length === 0) return;
        undoStack.push({ kind: 'delete', provisionUid: op.provisionUid, atomIds });
        redoStack.length = 0;
      }
    }

    function undoUserEdit(state, clientId, actorLabel = '') {
      if (undoStack.length === 0) return null;
      const entry = undoStack.pop();
      const seq = (state.clientClock[clientId] || 0) + 1;
      state.clientClock[clientId] = seq;
      state.lamport = (state.lamport || 0) + 1;
      const op = {
        opId: `${clientId}:${seq}`,
        clientId,
        actorUserId: userId,
        actorLabel,
        lamport: state.lamport,
        baseServerSeq: state.lastServerSeq || 0,
        deps: { ...(state.clientClock || {}) },
        opType: entry.kind === 'insert' ? 'text_delete' : 'text_restore',
        provisionUid: entry.provisionUid,
        payload: { targetIds: entry.atomIds },
      };
      applyOp(state, op);
      redoStack.push(entry);
      return op;
    }

    function redoUserEdit(state, clientId, actorLabel = '') {
      if (redoStack.length === 0) return null;
      const entry = redoStack.pop();
      const seq = (state.clientClock[clientId] || 0) + 1;
      state.clientClock[clientId] = seq;
      state.lamport = (state.lamport || 0) + 1;
      const op = {
        opId: `${clientId}:${seq}`,
        clientId,
        actorUserId: userId,
        actorLabel,
        lamport: state.lamport,
        baseServerSeq: state.lastServerSeq || 0,
        deps: { ...(state.clientClock || {}) },
        opType: entry.kind === 'insert' ? 'text_restore' : 'text_delete',
        provisionUid: entry.provisionUid,
        payload: { targetIds: entry.atomIds },
      };
      applyOp(state, op);
      undoStack.push(entry);
      return op;
    }

    return {
      recordAppliedOp,
      undoUserEdit,
      redoUserEdit,
      canUndo: () => undoStack.length > 0,
      canRedo: () => redoStack.length > 0,
    };
  }

  // --- Offline Queue & WebSocket Collaboration Client ---

  function getStorage(customStorage) {
    if (customStorage) return customStorage;
    try {
      return root.localStorage || null;
    } catch {
      return null;
    }
  }

  function collabQueueKey(userId, draftId) {
    return `lex:collab:${userId}:${draftId}`;
  }

  function loadOfflineQueue(userId, draftId, storage) {
    const st = getStorage(storage);
    if (!st || !userId || !draftId) return [];
    try {
      const raw = st.getItem(collabQueueKey(userId, draftId));
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function saveOfflineQueue(userId, draftId, ops, storage) {
    const st = getStorage(storage);
    if (!st || !userId || !draftId) return;
    try {
      if (!ops || ops.length === 0) {
        st.removeItem(collabQueueKey(userId, draftId));
      } else {
        st.setItem(collabQueueKey(userId, draftId), JSON.stringify(ops));
      }
    } catch {
      // ignore quota errors
    }
  }

  function enqueueOfflineOp(userId, draftId, op, storage) {
    const queue = loadOfflineQueue(userId, draftId, storage);
    if (!queue.some((q) => q.opId === op.opId)) {
      queue.push(op);
      saveOfflineQueue(userId, draftId, queue, storage);
    }
    return queue;
  }

  function ackOfflineOp(userId, draftId, opId, storage) {
    const queue = loadOfflineQueue(userId, draftId, storage).filter((q) => q.opId !== opId);
    saveOfflineQueue(userId, draftId, queue, storage);
    return queue;
  }

  function clearUserCollabStorage(userId, storage) {
    const st = getStorage(storage);
    if (!st || !userId) return;
    const prefix = `lex:collab:${userId}:`;
    try {
      const toDelete = [];
      for (let i = 0; i < st.length; i += 1) {
        const key = st.key(i);
        if (key && key.startsWith(prefix)) toDelete.push(key);
      }
      for (const k of toDelete) st.removeItem(k);
    } catch {
      // ignore
    }
  }

  const activeSessionState = {
    ws: null,
    draftId: null,
    userId: null,
    clientId: null,
    actorLabel: '',
    baseRevisionNumber: null,
    crdtState: null,
    undoTracker: null,
    storage: null,
    reconnectTimer: null,
    closedManually: false,
    revoked: false,
    handlers: {},
  };

  function generateClientId() {
    if (root.crypto && typeof root.crypto.randomUUID === 'function') {
      return `c-${root.crypto.randomUUID().slice(0, 8)}`;
    }
    return `c-${Math.random().toString(36).slice(2, 10)}`;
  }

  function resolveWsUrl(draftId, customUrl) {
    if (customUrl) return customUrl;
    const loc = root.location;
    if (!loc) return `/ws/amendments/${draftId}`;
    const proto = loc.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${loc.host}/ws/amendments/${draftId}`;
  }

  function disconnectCollab() {
    activeSessionState.closedManually = true;
    if (activeSessionState.reconnectTimer) {
      clearTimeout(activeSessionState.reconnectTimer);
      activeSessionState.reconnectTimer = null;
    }
    if (activeSessionState.ws) {
      try {
        activeSessionState.ws.close(1000, 'client_disconnect');
      } catch {
        // ignore
      }
      activeSessionState.ws = null;
    }
    activeSessionState.draftId = null;
    activeSessionState.baseRevisionNumber = null;
    activeSessionState.crdtState = null;
    activeSessionState.undoTracker = null;
  }

  function sendWsFrame(payload) {
    const ws = activeSessionState.ws;
    if (!ws || ws.readyState !== 1) return false;
    ws.send(JSON.stringify(payload));
    return true;
  }

  function flushOfflineQueue() {
    if (!activeSessionState.userId || !activeSessionState.draftId) return;
    const queue = loadOfflineQueue(
      activeSessionState.userId,
      activeSessionState.draftId,
      activeSessionState.storage
    );
    for (const op of queue) {
      if (!sendWsFrame({ type: 'op', ...op })) break;
    }
  }

  function connectCollab(opts = {}) {
    disconnectCollab();
    const draftId = opts.draftId;
    const userId = opts.userId;
    const clientId = opts.clientId || generateClientId();
    const actorLabel = opts.actorLabel || '';
    const WsCtor = opts.WebSocketImpl || root.WebSocket;

    activeSessionState.closedManually = false;
    activeSessionState.revoked = false;
    activeSessionState.draftId = draftId;
    activeSessionState.userId = userId;
    activeSessionState.clientId = clientId;
    activeSessionState.actorLabel = actorLabel;
    activeSessionState.storage = opts.storage || null;
    activeSessionState.undoTracker = createUndoTracker(userId);
    activeSessionState.handlers = {
      onSync: opts.onSync,
      onOp: opts.onOp,
      onPresence: opts.onPresence,
      onCheckpointed: opts.onCheckpointed,
      onError: opts.onError,
      onClose: opts.onClose,
      onStateChange: opts.onStateChange,
    };

    if (opts.initialSnapshot) {
      activeSessionState.crdtState = deserializeCrdtState(opts.initialSnapshot);
    }

    if (!WsCtor || !draftId) {
      return activeSessionState;
    }

    let reconnectDelay = 500;

    function openSocket() {
      if (activeSessionState.closedManually || activeSessionState.revoked) return;
      const url = resolveWsUrl(draftId, opts.wsUrl);
      const ws = new WsCtor(url);
      activeSessionState.ws = ws;

      ws.addEventListener('open', () => {
        reconnectDelay = 500;
        const lastServerSeq = activeSessionState.crdtState
          ? activeSessionState.crdtState.lastServerSeq || 0
          : 0;
        sendWsFrame({
          type: 'hello',
          lastServerSeq,
          baseRevisionNumber: activeSessionState.baseRevisionNumber,
          clientId,
        });
      });

      ws.addEventListener('message', (event) => {
        let msg;
        try {
          msg = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data));
        } catch {
          return;
        }
        if (!msg || !msg.type) return;

        if (msg.type === 'sync') {
          const sameDraftAndRev =
            activeSessionState.crdtState &&
            activeSessionState.baseRevisionNumber !== null &&
            activeSessionState.baseRevisionNumber === msg.baseRevisionNumber;

          if (!msg.crdtSnapshot && sameDraftAndRev) {
            // Incremental sync: retain local crdtState and apply only missed tailOps
          } else if (msg.crdtSnapshot) {
            const snapBaseSeq = Number(msg.crdtSnapshot.baseServerSeq) || 0;
            const curSeq = activeSessionState.crdtState
              ? activeSessionState.crdtState.lastServerSeq || 0
              : 0;
            const tailOps = Array.isArray(msg.tailOps) ? msg.tailOps : [];
            const tailMinSeq =
              tailOps.length > 0
                ? Math.min(...tailOps.map((o) => Number(o.serverSeq) || 0))
                : Infinity;
            // Only preserve existing crdtState when the server omitted intermediate ops <= curSeq
            if (sameDraftAndRev && curSeq > snapBaseSeq && tailMinSeq > curSeq) {
              // Keep existing crdtState (already includes ops up through curSeq)
            } else {
              activeSessionState.crdtState = deserializeCrdtState(msg.crdtSnapshot);
            }
          } else {
            activeSessionState.crdtState = deserializeCrdtState(null);
          }

          activeSessionState.baseRevisionNumber =
            msg.baseRevisionNumber !== undefined ? msg.baseRevisionNumber : null;

          if (Array.isArray(msg.tailOps)) {
            for (const tOp of msg.tailOps) {
              applyOp(activeSessionState.crdtState, tOp);
            }
          }
          activeSessionState.crdtState.lastServerSeq = Math.max(
            activeSessionState.crdtState.lastServerSeq || 0,
            Number(msg.serverSeq) || 0
          );
          // Replay queued local ops onto in-memory state and flush to server
          const queued = loadOfflineQueue(userId, draftId, activeSessionState.storage);
          for (const qOp of queued) {
            applyOp(activeSessionState.crdtState, qOp);
          }
          flushOfflineQueue();
          if (activeSessionState.handlers.onSync) {
            activeSessionState.handlers.onSync(msg, activeSessionState.crdtState);
          }
          if (activeSessionState.handlers.onStateChange) {
            activeSessionState.handlers.onStateChange(
              materializeProvisions(activeSessionState.crdtState),
              activeSessionState.crdtState
            );
          }
        } else if (msg.type === 'op_ack') {
          ackOfflineOp(userId, draftId, msg.opId, activeSessionState.storage);
          if (activeSessionState.crdtState && typeof msg.serverSeq === 'number') {
            activeSessionState.crdtState.lastServerSeq = Math.max(
              activeSessionState.crdtState.lastServerSeq || 0,
              msg.serverSeq
            );
          }
        } else if (msg.type === 'op_broadcast') {
          if (activeSessionState.crdtState) {
            applyOp(activeSessionState.crdtState, msg);
            if (activeSessionState.handlers.onStateChange) {
              activeSessionState.handlers.onStateChange(
                materializeProvisions(activeSessionState.crdtState),
                activeSessionState.crdtState
              );
            }
          }
          if (activeSessionState.handlers.onOp) {
            activeSessionState.handlers.onOp(msg, activeSessionState.crdtState);
          }
        } else if (msg.type === 'presence_update') {
          if (activeSessionState.handlers.onPresence) {
            activeSessionState.handlers.onPresence(msg.editors || []);
          }
        } else if (msg.type === 'checkpointed') {
          if (activeSessionState.handlers.onCheckpointed) {
            activeSessionState.handlers.onCheckpointed(msg.revision);
          }
        } else if (msg.type === 'error') {
          if (msg.code === 'RESYNC_REQUIRED') {
            sendWsFrame({
              type: 'hello',
              lastServerSeq: 0,
              baseRevisionNumber: null,
              clientId,
            });
          } else if (msg.code === 'ACCESS_REVOKED') {
            activeSessionState.revoked = true;
          }
          if (activeSessionState.handlers.onError) {
            activeSessionState.handlers.onError(msg);
          }
        }
      });

      ws.addEventListener('close', (ev) => {
        if (ev && ev.code === 4003) {
          activeSessionState.revoked = true;
        }
        if (activeSessionState.handlers.onClose) {
          activeSessionState.handlers.onClose(ev);
        }
        if (!activeSessionState.closedManually && !activeSessionState.revoked) {
          activeSessionState.reconnectTimer = setTimeout(() => {
            reconnectDelay = Math.min(reconnectDelay * 2, 10000);
            openSocket();
          }, reconnectDelay);
        }
      });
    }

    openSocket();
    return activeSessionState;
  }

  function applyLocalTextEdit(provisionUid, newText) {
    const state = activeSessionState.crdtState;
    if (!state) return [];
    const ops = buildTextEditOps(state, {
      provisionUid,
      newText,
      clientId: activeSessionState.clientId,
      userId: activeSessionState.userId,
      actorLabel: activeSessionState.actorLabel,
    });
    for (const op of ops) {
      applyOp(state, op);
      if (activeSessionState.undoTracker) {
        activeSessionState.undoTracker.recordAppliedOp(op);
      }
      enqueueOfflineOp(
        activeSessionState.userId,
        activeSessionState.draftId,
        op,
        activeSessionState.storage
      );
      sendWsFrame({ type: 'op', ...op });
    }
    if (activeSessionState.handlers.onStateChange) {
      activeSessionState.handlers.onStateChange(materializeProvisions(state), state);
    }
    return ops;
  }

  function undoUserEdit() {
    const state = activeSessionState.crdtState;
    if (!state || !activeSessionState.undoTracker) return null;
    const op = activeSessionState.undoTracker.undoUserEdit(
      state,
      activeSessionState.clientId,
      activeSessionState.actorLabel
    );
    if (!op) return null;
    enqueueOfflineOp(
      activeSessionState.userId,
      activeSessionState.draftId,
      op,
      activeSessionState.storage
    );
    sendWsFrame({ type: 'op', ...op });
    if (activeSessionState.handlers.onStateChange) {
      activeSessionState.handlers.onStateChange(materializeProvisions(state), state);
    }
    return op;
  }

  function redoUserEdit() {
    const state = activeSessionState.crdtState;
    if (!state || !activeSessionState.undoTracker) return null;
    const op = activeSessionState.undoTracker.redoUserEdit(
      state,
      activeSessionState.clientId,
      activeSessionState.actorLabel
    );
    if (!op) return null;
    enqueueOfflineOp(
      activeSessionState.userId,
      activeSessionState.draftId,
      op,
      activeSessionState.storage
    );
    sendWsFrame({ type: 'op', ...op });
    if (activeSessionState.handlers.onStateChange) {
      activeSessionState.handlers.onStateChange(materializeProvisions(state), state);
    }
    return op;
  }

  function sendPresence(provisionUid, cursorOffset = 0, selectionEnd = null) {
    return sendWsFrame({
      type: 'presence',
      provisionUid: provisionUid || null,
      cursorOffset: Number(cursorOffset) || 0,
      selectionEnd: selectionEnd !== null && selectionEnd !== undefined ? Number(selectionEnd) : null,
    });
  }

  const LexCollabCrdt = {
    normalizeAtomId,
    atomIdKey,
    parseOpId,
    compareRgaId,
    compareLww,
    isOpCausallyReady,
    createCrdtStateFromProvisions,
    deserializeCrdtState,
    applyOp,
    materializeProvisionText,
    materializeProvisions,
    getVisibleAtoms,
    buildTextEditOps,
    createUndoTracker,
  };

  const LexCollabClient = {
    connectCollab,
    disconnectCollab,
    sendPresence,
    applyLocalTextEdit,
    undoUserEdit,
    redoUserEdit,
    loadOfflineQueue,
    enqueueOfflineOp,
    ackOfflineOp,
    clearUserCollabStorage,
    getSessionState: () => activeSessionState,
  };

  return {
    LexCollabCrdt,
    LexCollabClient,
    connectCollab,
    disconnectCollab,
    sendPresence,
    applyLocalTextEdit,
    undoUserEdit,
    redoUserEdit,
    clearUserCollabStorage,
  };
});
