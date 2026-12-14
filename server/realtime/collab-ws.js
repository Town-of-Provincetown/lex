'use strict';

const { WebSocketServer, WebSocket } = require('ws');
const { parseCookies } = require('../app');
const { sha256, verifySignedValue } = require('../lib/crypto');
const { SESSION_COOKIE_NAME } = require('../middleware/auth');
const { withTransaction } = require('../db/pool');
const defaultWorkspaceService = require('../services/workspace-service');
const amendmentService = require('../services/amendment-service');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const activeHubs = new Set();

function rejectHttp(socket, status, message) {
  const statusText =
    status === 401
      ? 'Unauthorized'
      : status === 403
        ? 'Forbidden'
        : status === 404
          ? 'Not Found'
          : 'Bad Request';
  try {
    socket.write(
      `HTTP/1.1 ${status} ${statusText}\r\n` +
        `Content-Type: application/json\r\n` +
        `Connection: close\r\n\r\n` +
        JSON.stringify({ error: message })
    );
  } catch {
    // ignore write failure on closed socket
  }
  try {
    socket.destroy();
  } catch {
    // ignore
  }
}

function sendFrame(ws, payload) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  try {
    ws.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

function attachCollabServer(
  httpServer,
  {
    pool,
    config,
    logger,
    app = null,
    workspaceService = defaultWorkspaceService,
  } = {}
) {
  const wss = new WebSocketServer({ noServer: true });
  const rooms = new Map(); // draftId -> Set<conn>

  function getRoom(draftId) {
    let set = rooms.get(draftId);
    if (!set) {
      set = new Set();
      rooms.set(draftId, set);
    }
    return set;
  }

  function removeConnFromRoom(conn) {
    const room = rooms.get(conn.draftId);
    if (!room) return;
    room.delete(conn);
    if (room.size === 0) {
      rooms.delete(conn.draftId);
    } else {
      broadcastPresence(conn.draftId);
    }
  }

  function collectPresence(draftId) {
    const room = rooms.get(draftId);
    if (!room) return [];
    const editors = [];
    for (const c of room) {
      if (c.revoked) continue;
      editors.push({
        userId: c.userId,
        actorLabel: c.actorLabel,
        clientId: c.clientId,
        canWrite: c.canWrite,
        provisionUid: c.presence ? c.presence.provisionUid : null,
        cursorOffset: c.presence ? c.presence.cursorOffset : 0,
        selectionEnd: c.presence ? c.presence.selectionEnd : null,
      });
    }
    return editors;
  }

  function broadcastPresence(draftId) {
    const room = rooms.get(draftId);
    if (!room) return;
    const msg = { type: 'presence_update', editors: collectPresence(draftId) };
    for (const c of room) {
      if (!c.revoked) sendFrame(c.ws, msg);
    }
  }

  function revokeConnection(conn, message = 'Access revoked') {
    if (conn.revoked) return;
    conn.revoked = true;
    conn.presence = null;
    sendFrame(conn.ws, {
      type: 'error',
      code: 'ACCESS_REVOKED',
      message,
    });
    try {
      conn.ws.close(4003, 'ACCESS_REVOKED');
    } catch {
      try {
        conn.ws.terminate();
      } catch {
        // ignore
      }
    }
    removeConnFromRoom(conn);
  }

  function revokeUserWorkspace(workspaceId, userId, reason = 'Workspace membership revoked') {
    for (const room of rooms.values()) {
      for (const conn of Array.from(room)) {
        if (conn.workspaceId === workspaceId && conn.userId === userId) {
          revokeConnection(conn, reason);
        }
      }
    }
  }

  function revokeSession(sessionId, reason = 'Session revoked') {
    for (const room of rooms.values()) {
      for (const conn of Array.from(room)) {
        if (conn.sessionId === sessionId) {
          revokeConnection(conn, reason);
        }
      }
    }
  }

  function revokeUser(userId, reason = 'User access revoked') {
    for (const room of rooms.values()) {
      for (const conn of Array.from(room)) {
        if (conn.userId === userId) {
          revokeConnection(conn, reason);
        }
      }
    }
  }

  async function buildSyncPayload(draftId, sinceSeq = null, clientBaseRevisionNumber = null) {
    const draftRes = await pool.query('SELECT * FROM amendment_drafts WHERE id = $1 LIMIT 1', [
      draftId,
    ]);
    if (draftRes.rowCount === 0) return null;
    const draftRow = draftRes.rows[0];
    const revRes = draftRow.current_revision_id
      ? await pool.query('SELECT * FROM amendment_revisions WHERE id = $1 LIMIT 1', [
          draftRow.current_revision_id,
        ])
      : { rows: [] };
    const currentRev = revRes.rows[0] || null;
    const currentRevNum = currentRev ? currentRev.revision_number : draftRow.current_revision_number;
    const rawSnapshot = currentRev ? currentRev.crdt_snapshot_json : null;
    const baseSeq = (rawSnapshot && Number(rawSnapshot.baseServerSeq)) || 0;

    const canIncremental =
      sinceSeq !== null &&
      sinceSeq !== undefined &&
      Number(sinceSeq) > baseSeq &&
      clientBaseRevisionNumber !== null &&
      clientBaseRevisionNumber !== undefined &&
      Number(clientBaseRevisionNumber) === Number(currentRevNum);

    const crdtSnapshot = canIncremental ? null : rawSnapshot;
    const queryAfter = canIncremental ? Number(sinceSeq) : baseSeq;

    const opsRes = await pool.query(
      `SELECT server_seq, op_id, client_id, actor_user_id, actor_label, lamport, op_type, provision_uid, payload_json
       FROM amendment_collab_ops
       WHERE draft_id = $1 AND server_seq > $2
       ORDER BY server_seq ASC`,
      [draftId, queryAfter]
    );

    const maxRes = await pool.query(
      `SELECT COALESCE(MAX(server_seq), 0)::int AS max_seq FROM amendment_collab_ops WHERE draft_id = $1`,
      [draftId]
    );

    return {
      type: 'sync',
      draft: amendmentService.formatDraft(draftRow),
      baseRevisionNumber: currentRevNum,
      serverSeq: maxRes.rows[0]?.max_seq || 0,
      crdtSnapshot,
      tailOps: opsRes.rows.map((r) => ({
        serverSeq: r.server_seq,
        opId: r.op_id,
        clientId: r.client_id,
        actorUserId: r.actor_user_id,
        actorLabel: r.actor_label,
        lamport: r.lamport,
        opType: r.op_type,
        provisionUid: r.provision_uid,
        payload: r.payload_json,
      })),
      presence: collectPresence(draftId),
    };
  }

  async function broadcastSync(draftId) {
    const room = rooms.get(draftId);
    if (!room || room.size === 0) return;
    const payload = await buildSyncPayload(draftId, null);
    if (!payload) return;
    for (const conn of room) {
      if (!conn.revoked) {
        sendFrame(conn.ws, payload);
      }
    }
  }

  function broadcastOp(draftId, msg, excludeConn = null) {
    const room = rooms.get(draftId);
    if (!room) return;
    for (const conn of room) {
      if (conn !== excludeConn && !conn.revoked) {
        sendFrame(conn.ws, msg);
      }
    }
  }

  async function verifyActiveAuth(conn, requireWrite = false) {
    const sessRes = await pool.query(
      `SELECT s.id, s.revoked_at, s.expires_at, s.absolute_expires_at, u.status AS user_status
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.id = $1
       LIMIT 1`,
      [conn.sessionId]
    );
    if (sessRes.rowCount === 0) {
      return { ok: false, revoke: true, reason: 'Session no longer exists' };
    }
    const s = sessRes.rows[0];
    const nowMs = Date.now();
    if (
      s.revoked_at !== null ||
      new Date(s.expires_at).getTime() <= nowMs ||
      new Date(s.absolute_expires_at).getTime() <= nowMs ||
      s.user_status !== 'active'
    ) {
      return { ok: false, revoke: true, reason: 'Session expired or user disabled' };
    }

    const membership = await workspaceService.getMembership(conn.workspaceId, conn.userId, {
      pool,
    });
    if (!membership) {
      return { ok: false, revoke: true, reason: 'Workspace membership revoked' };
    }

    const hasWrite = workspaceService.hasCapability(membership, 'amendment_drafting');
    conn.canWrite = hasWrite;
    if (requireWrite && !hasWrite) {
      return { ok: false, revoke: false, reason: 'Write access requires amendment_drafting capability' };
    }
    return { ok: true, membership };
  }

  async function authenticateUpgrade(req) {
    const activeConfig = (app && app.locals && app.locals.config) || config;
    const parsedUrl = new URL(req.url || '/', 'http://localhost');
    const match = parsedUrl.pathname.match(/^\/ws\/amendments\/([^/]+)$/);
    if (!match) {
      return { errorStatus: 404, errorMessage: 'WebSocket endpoint not found' };
    }
    const draftId = match[1];
    if (!UUID_RE.test(draftId)) {
      return { errorStatus: 400, errorMessage: 'Invalid draftId' };
    }

    const originHeader = req.headers.origin;
    if (originHeader !== undefined) {
      if (!originHeader || originHeader === 'null') {
        return { errorStatus: 403, errorMessage: 'Invalid request origin' };
      }
      let parsedOrigin = null;
      try {
        parsedOrigin = new URL(originHeader).origin;
      } catch {
        parsedOrigin = null;
      }
      if (!parsedOrigin || !activeConfig?.origin || parsedOrigin !== activeConfig.origin) {
        return { errorStatus: 403, errorMessage: 'Invalid request origin' };
      }
    } else if (activeConfig && activeConfig.isProd) {
      return { errorStatus: 403, errorMessage: 'Origin header required' };
    }

    const cookies = parseCookies(req.headers.cookie || '');
    const cookieVal = cookies[SESSION_COOKIE_NAME];
    if (!cookieVal || !activeConfig?.signKey) {
      return { errorStatus: 401, errorMessage: 'Authentication required' };
    }
    const rawToken = verifySignedValue(cookieVal, activeConfig.signKey);
    if (!rawToken) {
      return { errorStatus: 401, errorMessage: 'Authentication required' };
    }

    const tokenHash = sha256(rawToken);
    const sessRes = await pool.query(
      `SELECT
         s.id AS session_id,
         s.user_id,
         s.expires_at,
         s.absolute_expires_at,
         s.revoked_at,
         u.email,
         u.display_name,
         u.status AS user_status
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = $1
       LIMIT 1`,
      [tokenHash]
    );
    if (sessRes.rowCount === 0) {
      return { errorStatus: 401, errorMessage: 'Authentication required' };
    }
    const row = sessRes.rows[0];
    const nowMs = Date.now();
    if (
      row.revoked_at !== null ||
      new Date(row.expires_at).getTime() <= nowMs ||
      new Date(row.absolute_expires_at).getTime() <= nowMs ||
      row.user_status !== 'active'
    ) {
      return { errorStatus: 401, errorMessage: 'Session invalid or user disabled' };
    }

    const draftRes = await pool.query('SELECT * FROM amendment_drafts WHERE id = $1 LIMIT 1', [
      draftId,
    ]);
    if (draftRes.rowCount === 0) {
      return { errorStatus: 404, errorMessage: 'Amendment draft not found' };
    }
    const draft = draftRes.rows[0];

    const membership = await workspaceService.getMembership(draft.workspace_id, row.user_id, {
      pool,
    });
    if (!membership) {
      return { errorStatus: 403, errorMessage: 'Access denied' };
    }

    return {
      draft,
      user: {
        id: row.user_id,
        email: row.email,
        displayName: row.display_name,
      },
      sessionId: row.session_id,
      membership,
    };
  }

  function onUpgrade(req, socket, head) {
    authenticateUpgrade(req)
      .then((auth) => {
        if (auth.errorStatus) {
          rejectHttp(socket, auth.errorStatus, auth.errorMessage);
          return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => {
          handleConnection(ws, auth);
        });
      })
      .catch((err) => {
        if (logger) logger.error('WS upgrade error', { err });
        rejectHttp(socket, 500, 'Internal server error');
      });
  }

  function handleConnection(ws, auth) {
    const conn = {
      ws,
      draftId: auth.draft.id,
      workspaceId: auth.draft.workspace_id,
      userId: auth.user.id,
      sessionId: auth.sessionId,
      actorLabel: auth.user.displayName || auth.user.email || 'user',
      clientId: null,
      canWrite: workspaceService.hasCapability(auth.membership, 'amendment_drafting'),
      revoked: false,
      presence: null,
    };

    const room = getRoom(conn.draftId);
    room.add(conn);

    // Serialize incoming message processing per connection so sequential client messages stay ordered
    let msgQueue = Promise.resolve();

    ws.on('message', (rawData) => {
      msgQueue = msgQueue
        .then(async () => {
          if (conn.revoked) return;
          let msg;
          try {
            msg = JSON.parse(typeof rawData === 'string' ? rawData : rawData.toString('utf8'));
          } catch {
            sendFrame(ws, { type: 'error', code: 'BAD_JSON', message: 'Invalid JSON frame' });
            return;
          }
          if (!msg || typeof msg !== 'object' || !msg.type) {
            sendFrame(ws, { type: 'error', code: 'BAD_MESSAGE', message: 'Message type required' });
            return;
          }

          if (msg.type === 'hello') {
            const check = await verifyActiveAuth(conn, false);
            if (!check.ok) {
              revokeConnection(conn, check.reason);
              return;
            }
            if (typeof msg.clientId === 'string' && msg.clientId.trim()) {
              conn.clientId = msg.clientId.trim();
            }
            const syncPayload = await buildSyncPayload(
              conn.draftId,
              msg.lastServerSeq !== undefined ? msg.lastServerSeq : null,
              msg.baseRevisionNumber !== undefined ? msg.baseRevisionNumber : null
            );
            if (syncPayload) {
              sendFrame(ws, syncPayload);
            }
            return;
          }

          if (msg.type === 'presence') {
            const check = await verifyActiveAuth(conn, false);
            if (!check.ok) {
              revokeConnection(conn, check.reason);
              return;
            }
            conn.presence = {
              provisionUid: msg.provisionUid || null,
              cursorOffset: Number(msg.cursorOffset) || 0,
              selectionEnd: msg.selectionEnd ?? null,
            };
            broadcastPresence(conn.draftId);
            return;
          }

          if (msg.type === 'op') {
            const check = await verifyActiveAuth(conn, true);
            if (!check.ok) {
              if (check.revoke) {
                revokeConnection(conn, check.reason);
              } else {
                sendFrame(ws, {
                  type: 'error',
                  code: 'FORBIDDEN',
                  opId: msg.opId || null,
                  message: check.reason,
                });
              }
              return;
            }

            try {
              const outcome = await withTransaction(pool, async (client) => {
                const dRes = await client.query(
                  'SELECT * FROM amendment_drafts WHERE id = $1 FOR UPDATE',
                  [conn.draftId]
                );
                if (dRes.rowCount === 0) {
                  throw Object.assign(new Error('Draft not found'), { status: 404 });
                }
                const draft = dRes.rows[0];
                const rRes = draft.current_revision_id
                  ? await client.query('SELECT * FROM amendment_revisions WHERE id = $1', [
                      draft.current_revision_id,
                    ])
                  : { rows: [] };
                const currentRev = rRes.rows[0] || null;
                const { crdtState } = await amendmentService.loadLatestCrdtStateWithTailOps(
                  client,
                  draft,
                  currentRev
                );

                const res = await amendmentService.appendSingleOpInTx(client, {
                  draft,
                  currentRev,
                  crdtState,
                  user: { id: conn.userId },
                  actorLabel: conn.actorLabel,
                  op: msg,
                });

                await client.query(`UPDATE amendment_drafts SET updated_at = now() WHERE id = $1`, [
                  draft.id,
                ]);
                return res;
              });

              sendFrame(ws, {
                type: 'op_ack',
                opId: outcome.opId,
                serverSeq: outcome.serverSeq,
                duplicate: outcome.duplicate,
                conflictFlags: outcome.conflictFlags,
              });

              if (!outcome.duplicate) {
                broadcastOp(
                  conn.draftId,
                  {
                    type: 'op_broadcast',
                    serverSeq: outcome.serverSeq,
                    opId: outcome.opId,
                    clientId: msg.clientId,
                    actorUserId: outcome.actorUserId,
                    actorLabel: outcome.actorLabel,
                    lamport: outcome.lamport,
                    opType: outcome.opType,
                    provisionUid: outcome.provisionUid,
                    payload: outcome.payload,
                    conflictFlags: outcome.conflictFlags,
                  },
                  conn
                );
              }
            } catch (err) {
              if (err && err.code === 'RESYNC_REQUIRED') {
                sendFrame(ws, {
                  type: 'error',
                  code: 'RESYNC_REQUIRED',
                  opId: msg.opId || null,
                  expectedServerSeq: err.extra?.expectedServerSeq ?? 0,
                  message: err.message,
                });
              } else {
                sendFrame(ws, {
                  type: 'error',
                  code: err && err.status === 400 ? 'BAD_OP' : 'OP_FAILED',
                  opId: msg.opId || null,
                  message: err && err.message ? err.message : 'Failed to apply operation',
                });
              }
            }
            return;
          }

          if (msg.type === 'checkpoint') {
            const check = await verifyActiveAuth(conn, true);
            if (!check.ok) {
              if (check.revoke) {
                revokeConnection(conn, check.reason);
              } else {
                sendFrame(ws, { type: 'error', code: 'FORBIDDEN', message: check.reason });
              }
              return;
            }
            const cpRes = await amendmentService.checkpointDraft({
              pool,
              workspaceService,
              user: { id: conn.userId, displayName: conn.actorLabel },
              draftId: conn.draftId,
              body: msg,
              collabHub: hub,
            });
            sendFrame(ws, {
              type: 'checkpointed',
              revision: cpRes.body.revision,
              serverSeq: cpRes.body.serverSeq,
            });
          }
        })
        .catch((err) => {
          if (logger) logger.error('WS message handler error', { err });
        });
    });

    ws.on('close', () => {
      removeConnFromRoom(conn);
    });

    ws.on('error', () => {
      removeConnFromRoom(conn);
    });
  }

  httpServer.on('upgrade', onUpgrade);

  const hub = {
    wss,
    broadcastSync,
    broadcastOp,
    revokeUserWorkspace,
    revokeSession,
    revokeUser,
    async close() {
      activeHubs.delete(hub);
      httpServer.removeListener('upgrade', onUpgrade);
      for (const room of rooms.values()) {
        for (const conn of Array.from(room)) {
          try {
            conn.ws.close(1001, 'server_shutdown');
          } catch {
            // ignore
          }
        }
      }
      rooms.clear();
      await new Promise((resolve) => wss.close(() => resolve()));
    },
  };

  activeHubs.add(hub);
  if (app && app.locals) {
    app.locals.collabHub = hub;
  }
  return hub;
}

function revokeUserWorkspaceAll(workspaceId, userId, reason) {
  for (const hub of activeHubs) {
    hub.revokeUserWorkspace(workspaceId, userId, reason);
  }
}

function revokeSessionAll(sessionId, reason) {
  for (const hub of activeHubs) {
    hub.revokeSession(sessionId, reason);
  }
}

function revokeUserAll(userId, reason) {
  for (const hub of activeHubs) {
    hub.revokeUser(userId, reason);
  }
}

async function broadcastSyncToAll(draftId) {
  for (const hub of activeHubs) {
    await hub.broadcastSync(draftId).catch(() => {});
  }
}

function broadcastOpToAll(draftId, msg) {
  for (const hub of activeHubs) {
    hub.broadcastOp(draftId, msg);
  }
}

module.exports = {
  attachCollabServer,
  revokeUserWorkspaceAll,
  revokeSessionAll,
  revokeUserAll,
  broadcastSyncToAll,
  broadcastOpToAll,
};
