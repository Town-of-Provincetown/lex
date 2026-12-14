'use strict';

const { sha256, randomToken } = require('../lib/crypto');
const { withTransaction } = require('../db/pool');

const ROLE_CAPABILITIES = {
  owner: {
    structural_editing: true,
    amendment_drafting: true,
    submit: true,
    review: true,
    approval: true,
    certify_amendment: true,
    public_release: true,
    publish_amendment: true,
    admin: true,
  },
  editor: {
    structural_editing: true,
    amendment_drafting: true,
    submit: true,
    review: false,
    approval: false,
    certify_amendment: false,
    public_release: false,
    publish_amendment: false,
    admin: false,
  },
  reviewer: {
    structural_editing: false,
    amendment_drafting: false,
    submit: false,
    review: true,
    approval: true,
    certify_amendment: true,
    public_release: false,
    publish_amendment: false,
    admin: false,
  },
  reader: {
    structural_editing: false,
    amendment_drafting: false,
    submit: false,
    review: false,
    approval: false,
    certify_amendment: false,
    public_release: false,
    publish_amendment: false,
    admin: false,
  },
};

const VALID_ROLES = Object.keys(ROLE_CAPABILITIES);
const VALID_CAPABILITIES = Object.keys(ROLE_CAPABILITIES.owner);
const VALID_COLLECTIONS = new Set(['g', 'p', 'h', 'z']);
const ROLE_ALLOWLIST_KEYS = ['submitRoles', 'reviewRoles', 'approveRoles', 'publishRoles'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const DEFAULT_RELEASE_POLICY = Object.freeze({
  allowSelfApproval: false,
  requireSeparatePublisher: true,
  requireSeparateAmendmentCertifier: true,
  collections: {},
});

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function isUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value);
}

function normalizeEmail(email) {
  if (typeof email !== 'string') return '';
  return email.trim();
}

function validateEmail(email) {
  const normalized = normalizeEmail(email);
  if (!normalized || normalized.length > 320 || !EMAIL_RE.test(normalized)) {
    throw httpError(400, 'Valid email address is required');
  }
  return normalized;
}

function validateRole(role) {
  if (typeof role !== 'string' || !VALID_ROLES.includes(role)) {
    throw httpError(400, `Invalid role; must be one of: ${VALID_ROLES.join(', ')}`);
  }
  return role;
}

function validateCapabilitiesOverride(capabilities) {
  if (capabilities === undefined || capabilities === null) {
    return {};
  }
  if (typeof capabilities !== 'object' || Array.isArray(capabilities)) {
    throw httpError(400, 'Capabilities override must be a JSON object');
  }
  const clean = {};
  for (const [key, val] of Object.entries(capabilities)) {
    if (key === 'collections') {
      if (typeof val !== 'object' || val === null || Array.isArray(val)) {
        throw httpError(400, 'capabilities.collections must be a JSON object');
      }
      const cleanCols = {};
      for (const [col, colCaps] of Object.entries(val)) {
        if (!VALID_COLLECTIONS.has(col)) {
          throw httpError(400, `Invalid collection code in capabilities: ${col}`);
        }
        if (typeof colCaps !== 'object' || colCaps === null || Array.isArray(colCaps)) {
          throw httpError(400, `capabilities.collections.${col} must be a JSON object`);
        }
        const cleanColCaps = {};
        for (const [capKey, capVal] of Object.entries(colCaps)) {
          if (!VALID_CAPABILITIES.includes(capKey)) {
            throw httpError(400, `Unknown capability: ${capKey}`);
          }
          if (typeof capVal !== 'boolean') {
            throw httpError(400, `Capability override "${col}.${capKey}" must be a boolean`);
          }
          cleanColCaps[capKey] = capVal;
        }
        cleanCols[col] = cleanColCaps;
      }
      clean.collections = cleanCols;
      continue;
    }
    if (!VALID_CAPABILITIES.includes(key)) {
      throw httpError(400, `Unknown capability: ${key}`);
    }
    if (typeof val !== 'boolean') {
      throw httpError(400, `Capability override "${key}" must be a boolean`);
    }
    clean[key] = val;
  }
  return clean;
}

function validateRoleAllowlist(raw, label) {
  if (!Array.isArray(raw)) {
    throw httpError(400, `${label} must be an array of roles`);
  }
  const out = [];
  for (const r of raw) {
    if (typeof r !== 'string' || !VALID_ROLES.includes(r)) {
      throw httpError(400, `Invalid role in ${label}: ${r}`);
    }
    if (!out.includes(r)) out.push(r);
  }
  return out;
}

function validateReleasePolicy(policy) {
  if (policy === undefined || policy === null) {
    return { ...DEFAULT_RELEASE_POLICY, collections: {} };
  }
  if (typeof policy !== 'object' || Array.isArray(policy)) {
    throw httpError(400, 'Release policy must be a JSON object');
  }
  const allowedTop = new Set([
    'allowSelfApproval',
    'requireSeparatePublisher',
    'requireSeparateAmendmentCertifier',
    'collections',
  ]);
  for (const key of Object.keys(policy)) {
    if (!allowedTop.has(key)) {
      throw httpError(400, `Unknown releasePolicy field: ${key}`);
    }
  }
  if (policy.allowSelfApproval !== undefined && typeof policy.allowSelfApproval !== 'boolean') {
    throw httpError(400, 'releasePolicy.allowSelfApproval must be a boolean');
  }
  if (
    policy.requireSeparatePublisher !== undefined &&
    typeof policy.requireSeparatePublisher !== 'boolean'
  ) {
    throw httpError(400, 'releasePolicy.requireSeparatePublisher must be a boolean');
  }
  if (
    policy.requireSeparateAmendmentCertifier !== undefined &&
    typeof policy.requireSeparateAmendmentCertifier !== 'boolean'
  ) {
    throw httpError(400, 'releasePolicy.requireSeparateAmendmentCertifier must be a boolean');
  }

  const out = {
    allowSelfApproval:
      policy.allowSelfApproval !== undefined ? Boolean(policy.allowSelfApproval) : false,
    requireSeparatePublisher:
      policy.requireSeparatePublisher !== undefined ? Boolean(policy.requireSeparatePublisher) : true,
    requireSeparateAmendmentCertifier:
      policy.requireSeparateAmendmentCertifier !== undefined
        ? Boolean(policy.requireSeparateAmendmentCertifier)
        : true,
    collections: {},
  };

  if (policy.collections !== undefined) {
    if (typeof policy.collections !== 'object' || policy.collections === null || Array.isArray(policy.collections)) {
      throw httpError(400, 'releasePolicy.collections must be an object');
    }
    const allowedSub = new Set([
      'allowSelfApproval',
      'requireSeparatePublisher',
      'requireSeparateAmendmentCertifier',
      ...ROLE_ALLOWLIST_KEYS,
    ]);
    for (const [col, sub] of Object.entries(policy.collections)) {
      if (!VALID_COLLECTIONS.has(col)) {
        throw httpError(400, `Invalid collection code in releasePolicy: ${col}`);
      }
      if (typeof sub !== 'object' || sub === null || Array.isArray(sub)) {
        throw httpError(400, `releasePolicy.collections.${col} must be an object`);
      }
      for (const key of Object.keys(sub)) {
        if (!allowedSub.has(key)) {
          throw httpError(400, `Unknown field in releasePolicy.collections.${col}: ${key}`);
        }
      }
      const cleanSub = {};
      if (sub.allowSelfApproval !== undefined) {
        if (typeof sub.allowSelfApproval !== 'boolean') {
          throw httpError(400, `releasePolicy.collections.${col}.allowSelfApproval must be a boolean`);
        }
        cleanSub.allowSelfApproval = sub.allowSelfApproval;
      }
      if (sub.requireSeparatePublisher !== undefined) {
        if (typeof sub.requireSeparatePublisher !== 'boolean') {
          throw httpError(400, `releasePolicy.collections.${col}.requireSeparatePublisher must be a boolean`);
        }
        cleanSub.requireSeparatePublisher = sub.requireSeparatePublisher;
      }
      if (sub.requireSeparateAmendmentCertifier !== undefined) {
        if (typeof sub.requireSeparateAmendmentCertifier !== 'boolean') {
          throw httpError(
            400,
            `releasePolicy.collections.${col}.requireSeparateAmendmentCertifier must be a boolean`
          );
        }
        cleanSub.requireSeparateAmendmentCertifier = sub.requireSeparateAmendmentCertifier;
      }
      for (const rk of ROLE_ALLOWLIST_KEYS) {
        if (sub[rk] !== undefined) {
          cleanSub[rk] = validateRoleAllowlist(sub[rk], `releasePolicy.collections.${col}.${rk}`);
        }
      }
      out.collections[col] = cleanSub;
    }
  }
  return out;
}

function resolveCollectionPolicy(releasePolicy, collectionCode = null) {
  const policy = releasePolicy && typeof releasePolicy === 'object' ? releasePolicy : {};
  const col =
    collectionCode &&
    policy.collections &&
    typeof policy.collections === 'object' &&
    policy.collections[collectionCode] &&
    typeof policy.collections[collectionCode] === 'object'
      ? policy.collections[collectionCode]
      : {};
  return {
    allowSelfApproval:
      col.allowSelfApproval !== undefined
        ? Boolean(col.allowSelfApproval)
        : policy.allowSelfApproval !== undefined
          ? Boolean(policy.allowSelfApproval)
          : false,
    requireSeparatePublisher:
      col.requireSeparatePublisher !== undefined
        ? Boolean(col.requireSeparatePublisher)
        : policy.requireSeparatePublisher !== undefined
          ? Boolean(policy.requireSeparatePublisher)
          : true,
    requireSeparateAmendmentCertifier:
      col.requireSeparateAmendmentCertifier !== undefined
        ? Boolean(col.requireSeparateAmendmentCertifier)
        : policy.requireSeparateAmendmentCertifier !== undefined
          ? Boolean(policy.requireSeparateAmendmentCertifier)
          : true,
    submitRoles: Array.isArray(col.submitRoles) ? col.submitRoles : null,
    reviewRoles: Array.isArray(col.reviewRoles) ? col.reviewRoles : null,
    approveRoles: Array.isArray(col.approveRoles) ? col.approveRoles : null,
    publishRoles: Array.isArray(col.publishRoles) ? col.publishRoles : null,
  };
}

function hasCapability(membership, capability, collectionCode = null) {
  if (!membership || !membership.role) return false;
  const base = ROLE_CAPABILITIES[membership.role] || {};
  const overrides =
    membership.capabilities && typeof membership.capabilities === 'object'
      ? membership.capabilities
      : {};
  if (
    collectionCode &&
    overrides.collections &&
    typeof overrides.collections === 'object' &&
    overrides.collections[collectionCode] &&
    typeof overrides.collections[collectionCode] === 'object' &&
    Object.prototype.hasOwnProperty.call(overrides.collections[collectionCode], capability)
  ) {
    return Boolean(overrides.collections[collectionCode][capability]);
  }
  if (Object.prototype.hasOwnProperty.call(overrides, capability)) {
    return Boolean(overrides[capability]);
  }
  return Boolean(base[capability]);
}

function computeEffectiveCapabilities(membership, collectionCode = null) {
  const effective = {};
  for (const cap of VALID_CAPABILITIES) {
    effective[cap] = hasCapability(membership, cap, collectionCode);
  }
  return effective;
}

function slugifyWorkspaceName(name) {
  const base = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return base || 'workspace';
}

function queryTarget({ client, pool } = {}) {
  const target = client || pool;
  if (!target) {
    throw httpError(500, 'Database connection is unavailable');
  }
  return target;
}

async function recordMembershipEvent(client, { workspaceId, actorUser, action, targetType, targetId, metadata = {} }) {
  const actorLabel = (actorUser && (actorUser.displayName || actorUser.display_name || actorUser.email)) || 'system';
  await client.query(
    `INSERT INTO editorial_events (
       event_category, workspace_id, actor_user_id, actor_label, action,
       target_type, target_id, metadata
     ) VALUES ('membership', $1, $2, $3, $4, $5, $6, $7::jsonb)`,
    [
      workspaceId,
      actorUser ? actorUser.id : null,
      actorLabel,
      action,
      targetType || null,
      targetId ? String(targetId) : null,
      JSON.stringify(metadata),
    ]
  );
}

async function ensurePersonalWorkspace(client, user) {
  const existing = await client.query(
    `SELECT id, slug, name, kind, release_policy
     FROM workspaces
     WHERE kind = 'personal' AND owner_user_id = $1
     LIMIT 1`,
    [user.id]
  );

  let workspace;
  if (existing.rowCount > 0) {
    workspace = existing.rows[0];
  } else {
    const baseSlug = `personal-${user.id.slice(0, 8)}`;
    const displayName = user.displayName || user.display_name || user.email || 'Personal';
    let inserted = await client.query(
      `INSERT INTO workspaces (slug, name, kind, owner_user_id)
       VALUES ($1, $2, 'personal', $3)
       ON CONFLICT (slug) DO NOTHING
       RETURNING id, slug, name, kind, release_policy`,
      [baseSlug, `${displayName} Personal`, user.id]
    );
    if (inserted.rowCount === 0) {
      const fallbackSlug = `personal-${user.id.slice(0, 8)}-${randomToken(4).toLowerCase()}`;
      inserted = await client.query(
        `INSERT INTO workspaces (slug, name, kind, owner_user_id)
         VALUES ($1, $2, 'personal', $3)
         RETURNING id, slug, name, kind, release_policy`,
        [fallbackSlug, `${displayName} Personal`, user.id]
      );
    }
    workspace = inserted.rows[0];
  }

  await client.query(
    `INSERT INTO workspace_memberships (workspace_id, user_id, role)
     VALUES ($1, $2, 'owner')
     ON CONFLICT (workspace_id, user_id) DO NOTHING`,
    [workspace.id, user.id]
  );

  return workspace;
}

async function getMembership(workspaceId, userId, options = {}) {
  if (!isUuid(workspaceId) || !isUuid(userId)) {
    return null;
  }
  const db = queryTarget(options);
  const res = await db.query(
    `SELECT
       wm.workspace_id,
       wm.user_id,
       wm.role,
       wm.capabilities,
       w.kind AS workspace_kind,
       w.name AS workspace_name,
       w.slug AS workspace_slug,
       w.release_policy
     FROM workspace_memberships wm
     JOIN workspaces w ON w.id = wm.workspace_id
     WHERE wm.workspace_id = $1 AND wm.user_id = $2
     LIMIT 1`,
    [workspaceId, userId]
  );
  return res.rowCount > 0 ? res.rows[0] : null;
}

async function assertDocumentAccess(userId, documentId, requiredCapability = null, options = {}) {
  if (!isUuid(documentId)) {
    throw httpError(404, 'Document not found');
  }
  const db = queryTarget(options);
  const lockSql = options.forUpdate ? ' FOR UPDATE' : '';
  const docRes = await db.query(`SELECT * FROM documents WHERE id = $1${lockSql}`, [documentId]);
  if (docRes.rowCount === 0) {
    throw httpError(404, 'Document not found');
  }

  const doc = docRes.rows[0];

  if (doc.scope_type === 'personal') {
    if (!userId || doc.owner_user_id !== userId) {
      throw httpError(403, 'Access denied');
    }
    return { document: doc, membership: null };
  }

  if (doc.scope_type === 'workspace') {
    if (!userId) {
      throw httpError(403, 'Access denied');
    }
    const membership = await getMembership(doc.workspace_id, userId, options);
    if (!membership || (requiredCapability && !hasCapability(membership, requiredCapability, doc.collection_code))) {
      throw httpError(403, 'Access denied');
    }
    return { document: doc, membership };
  }

  if (doc.scope_type === 'public_edition') {
    if (requiredCapability !== null) {
      throw httpError(403, 'Access denied');
    }
    return { document: doc, membership: null };
  }

  throw httpError(403, 'Access denied');
}

async function listUserWorkspaces(db, userId) {
  const res = await db.query(
    `SELECT
       w.id,
       w.slug,
       w.name,
       w.kind,
       w.owner_user_id,
       w.release_policy,
       w.created_at,
       w.updated_at,
       wm.role,
       wm.capabilities
     FROM workspace_memberships wm
     JOIN workspaces w ON w.id = wm.workspace_id
     WHERE wm.user_id = $1
     ORDER BY (CASE WHEN w.kind = 'personal' THEN 0 ELSE 1 END), w.name ASC`,
    [userId]
  );

  return res.rows.map((row) => ({
    id: row.id,
    slug: row.slug,
    name: row.name,
    kind: row.kind,
    ownerUserId: row.owner_user_id,
    releasePolicy: row.release_policy,
    role: row.role,
    capabilities: row.capabilities || {},
    effectiveCapabilities: computeEffectiveCapabilities(row),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }));
}

async function createTeamWorkspace(pool, { user, name, slug, releasePolicy }) {
  const cleanName = typeof name === 'string' ? name.trim() : '';
  if (!cleanName || cleanName.length > 120) {
    throw httpError(400, 'Workspace name must be 1 to 120 characters');
  }
  const cleanPolicy = validateReleasePolicy(releasePolicy);
  const rawSlug = typeof slug === 'string' && slug.trim() ? slugifyWorkspaceName(slug) : slugifyWorkspaceName(cleanName);
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(rawSlug)) {
    throw httpError(400, 'Invalid workspace slug');
  }

  return withTransaction(pool, async (client) => {
    let candidateSlug = rawSlug;
    const existingSlug = await client.query('SELECT 1 FROM workspaces WHERE slug = $1', [candidateSlug]);
    if (existingSlug.rowCount > 0) {
      if (slug && slug.trim()) {
        throw httpError(409, 'Workspace slug is already in use');
      }
      candidateSlug = `${rawSlug}-${randomToken(3).toLowerCase().replace(/[^a-z0-9]/g, 'x')}`.slice(0, 63);
    }

    const wsRes = await client.query(
      `INSERT INTO workspaces (slug, name, kind, owner_user_id, release_policy)
       VALUES ($1, $2, 'team', $3, $4::jsonb)
       RETURNING id, slug, name, kind, owner_user_id, release_policy, created_at, updated_at`,
      [candidateSlug, cleanName, user.id, JSON.stringify(cleanPolicy)]
    );
    const ws = wsRes.rows[0];

    await client.query(
      `INSERT INTO workspace_memberships (workspace_id, user_id, role, capabilities)
       VALUES ($1, $2, 'owner', '{}'::jsonb)`,
      [ws.id, user.id]
    );

    await recordMembershipEvent(client, {
      workspaceId: ws.id,
      actorUser: user,
      action: 'workspace_created',
      targetType: 'workspace',
      targetId: ws.id,
      metadata: { name: ws.name, slug: ws.slug, kind: 'team' },
    });

    return {
      id: ws.id,
      slug: ws.slug,
      name: ws.name,
      kind: ws.kind,
      ownerUserId: ws.owner_user_id,
      releasePolicy: ws.release_policy,
      role: 'owner',
      capabilities: {},
      effectiveCapabilities: computeEffectiveCapabilities({ role: 'owner', capabilities: {} }),
      createdAt: ws.created_at,
      updatedAt: ws.updated_at,
    };
  });
}

async function updateReleasePolicy(pool, { workspaceId, actorUser, releasePolicy }) {
  const cleanPolicy = validateReleasePolicy(releasePolicy);
  return withTransaction(pool, async (client) => {
    const wsRes = await client.query(
      'SELECT id, kind, release_policy FROM workspaces WHERE id = $1 FOR UPDATE',
      [workspaceId]
    );
    if (wsRes.rowCount === 0) {
      throw httpError(404, 'Workspace not found');
    }
    const prior = wsRes.rows[0].release_policy;
    const upd = await client.query(
      `UPDATE workspaces
       SET release_policy = $2::jsonb, updated_at = now()
       WHERE id = $1
       RETURNING id, slug, name, kind, release_policy, updated_at`,
      [workspaceId, JSON.stringify(cleanPolicy)]
    );

    await recordMembershipEvent(client, {
      workspaceId,
      actorUser,
      action: 'release_policy_updated',
      targetType: 'workspace',
      targetId: workspaceId,
      metadata: { previousPolicy: prior, releasePolicy: cleanPolicy },
    });

    return upd.rows[0];
  });
}

async function listMembers(pool, workspaceId) {
  const res = await pool.query(
    `SELECT
       wm.user_id,
       wm.role,
       wm.capabilities,
       wm.created_at,
       wm.updated_at,
       u.email,
       u.display_name,
       u.status
     FROM workspace_memberships wm
     JOIN users u ON u.id = wm.user_id
     WHERE wm.workspace_id = $1
     ORDER BY
       (CASE wm.role
         WHEN 'owner' THEN 0
         WHEN 'editor' THEN 1
         WHEN 'reviewer' THEN 2
         ELSE 3
       END),
       lower(u.display_name) ASC`,
    [workspaceId]
  );

  return res.rows.map((row) => ({
    userId: row.user_id,
    email: row.email,
    displayName: row.display_name,
    status: row.status,
    role: row.role,
    capabilities: row.capabilities || {},
    effectiveCapabilities: computeEffectiveCapabilities(row),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }));
}

async function listInvitations(pool, workspaceId) {
  const res = await pool.query(
    `SELECT
       wi.id,
       wi.workspace_id,
       wi.invited_email,
       wi.role,
       wi.capabilities,
       wi.invited_by,
       wi.expires_at,
       wi.accepted_at,
       wi.revoked_at,
       wi.created_at,
       u.display_name AS invited_by_name
     FROM workspace_invitations wi
     LEFT JOIN users u ON u.id = wi.invited_by
     WHERE wi.workspace_id = $1
     ORDER BY wi.created_at DESC
     LIMIT 100`,
    [workspaceId]
  );

  return res.rows.map((row) => ({
    id: row.id,
    workspaceId: row.workspace_id,
    invitedEmail: row.invited_email,
    role: row.role,
    capabilities: row.capabilities || {},
    invitedBy: row.invited_by,
    invitedByName: row.invited_by_name,
    expiresAt: row.expires_at,
    acceptedAt: row.accepted_at,
    revokedAt: row.revoked_at,
    createdAt: row.created_at,
  }));
}

async function listMembershipAuditEvents(pool, workspaceId) {
  const res = await pool.query(
    `SELECT
       id,
       event_category,
       workspace_id,
       actor_user_id,
       actor_label,
       action,
       target_type,
       target_id,
       metadata,
       created_at
     FROM editorial_events
     WHERE workspace_id = $1 AND event_category = 'membership'
     ORDER BY created_at DESC
     LIMIT 200`,
    [workspaceId]
  );

  return res.rows.map((row) => ({
    id: row.id,
    eventCategory: row.event_category,
    workspaceId: row.workspace_id,
    actorUserId: row.actor_user_id,
    actorLabel: row.actor_label,
    action: row.action,
    targetType: row.target_type,
    targetId: row.target_id,
    metadata: row.metadata || {},
    createdAt: row.created_at,
  }));
}

async function createInvitation(pool, config, mailer, { workspaceId, actorUser, invitedEmail, role, capabilities }) {
  const email = validateEmail(invitedEmail);
  const validRole = validateRole(role);
  const cleanCaps = validateCapabilitiesOverride(capabilities);

  const result = await withTransaction(pool, async (client) => {
    const wsRes = await client.query(
      'SELECT id, name, kind FROM workspaces WHERE id = $1 FOR UPDATE',
      [workspaceId]
    );
    if (wsRes.rowCount === 0) {
      throw httpError(404, 'Workspace not found');
    }
    const ws = wsRes.rows[0];
    if (ws.kind !== 'team') {
      throw httpError(400, 'Cannot invite members to a personal workspace');
    }

    const existingUserRes = await client.query(
      'SELECT id, status, password_hash FROM users WHERE lower(email) = lower($1) LIMIT 1',
      [email]
    );
    const existingUser = existingUserRes.rowCount > 0 ? existingUserRes.rows[0] : null;

    if (existingUser) {
      if (existingUser.status === 'disabled') {
        throw httpError(409, 'Target user account is disabled');
      }
      const existingMember = await client.query(
        'SELECT 1 FROM workspace_memberships WHERE workspace_id = $1 AND user_id = $2',
        [workspaceId, existingUser.id]
      );
      if (existingMember.rowCount > 0) {
        throw httpError(409, 'User is already a member of this workspace');
      }
    }

    // Revoke any prior pending invitation for (workspace_id, lower(invited_email))
    await client.query(
      `UPDATE workspace_invitations
       SET revoked_at = now()
       WHERE workspace_id = $1
         AND lower(invited_email) = lower($2)
         AND accepted_at IS NULL
         AND revoked_at IS NULL`,
      [workspaceId, email]
    );

    const rawToken = randomToken(32);
    const tokenHash = sha256(rawToken);
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

    const invRes = await client.query(
      `INSERT INTO workspace_invitations (
         workspace_id, invited_email, role, capabilities, token_hash, invited_by, expires_at
       ) VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7)
       RETURNING id, workspace_id, invited_email, role, capabilities, expires_at, created_at`,
      [workspaceId, email, validRole, JSON.stringify(cleanCaps), tokenHash, actorUser.id, expiresAt]
    );
    const inv = invRes.rows[0];

    await recordMembershipEvent(client, {
      workspaceId,
      actorUser,
      action: 'invitation_created',
      targetType: 'workspace_invitation',
      targetId: inv.id,
      metadata: {
        invitedEmail: email.toLowerCase(),
        role: validRole,
        capabilities: cleanCaps,
      },
    });

    const isSetup = !existingUser || existingUser.status !== 'active' || !existingUser.password_hash;
    const hashFragment = isSetup ? `#setup/${rawToken}` : `#invite/${rawToken}`;
    const inviteUrl = `${config.origin}/${hashFragment}`;

    return {
      invitation: {
        id: inv.id,
        workspaceId: inv.workspace_id,
        invitedEmail: inv.invited_email,
        role: inv.role,
        capabilities: inv.capabilities || {},
        expiresAt: inv.expires_at,
        createdAt: inv.created_at,
      },
      inviteUrl,
      hashFragment,
      isSetup,
      workspaceName: ws.name,
    };
  });

  if (mailer) {
    await mailer.sendInviteEmail({
      to: email,
      workspaceName: result.workspaceName,
      inviterName: actorUser.displayName || actorUser.email,
      role: validRole,
      url: result.inviteUrl,
      isSetup: result.isSetup,
    });
  }

  return {
    invitation: result.invitation,
    inviteUrl: result.inviteUrl,
    hashFragment: result.hashFragment,
  };
}

async function acceptInvitation(pool, { user, token }) {
  if (typeof token !== 'string' || !token.trim()) {
    throw httpError(400, 'Invitation token is required');
  }
  const tokenHash = sha256(token.trim());

  return withTransaction(pool, async (client) => {
    const invRes = await client.query(
      `SELECT wi.*, w.name AS workspace_name, w.slug AS workspace_slug, w.kind AS workspace_kind
       FROM workspace_invitations wi
       JOIN workspaces w ON w.id = wi.workspace_id
       WHERE wi.token_hash = $1
       FOR UPDATE OF wi`,
      [tokenHash]
    );

    if (invRes.rowCount === 0) {
      throw httpError(404, 'Invalid invitation token');
    }
    const inv = invRes.rows[0];

    if (inv.revoked_at !== null) {
      throw httpError(400, 'Invitation has been revoked');
    }
    if (inv.accepted_at !== null) {
      throw httpError(409, 'Invitation has already been accepted');
    }
    if (new Date(inv.expires_at).getTime() <= Date.now()) {
      throw httpError(400, 'Invitation has expired');
    }

    if (user.email.toLowerCase() !== inv.invited_email.toLowerCase()) {
      throw httpError(403, 'Invitation email does not match signed-in account');
    }

    await client.query(
      `UPDATE workspace_invitations
       SET accepted_at = now(), accepted_by = $2
       WHERE id = $1`,
      [inv.id, user.id]
    );

    await client.query(
      `INSERT INTO workspace_memberships (workspace_id, user_id, role, capabilities)
       VALUES ($1, $2, $3, $4::jsonb)
       ON CONFLICT (workspace_id, user_id)
       DO UPDATE SET role = EXCLUDED.role, capabilities = EXCLUDED.capabilities, updated_at = now()`,
      [inv.workspace_id, user.id, inv.role, JSON.stringify(inv.capabilities || {})]
    );

    await recordMembershipEvent(client, {
      workspaceId: inv.workspace_id,
      actorUser: user,
      action: 'invitation_accepted',
      targetType: 'workspace_invitation',
      targetId: inv.id,
      metadata: {
        userId: user.id,
        role: inv.role,
      },
    });

    return {
      workspaceId: inv.workspace_id,
      workspaceName: inv.workspace_name,
      workspaceSlug: inv.workspace_slug,
      role: inv.role,
      capabilities: inv.capabilities || {},
      effectiveCapabilities: computeEffectiveCapabilities({ role: inv.role, capabilities: inv.capabilities }),
    };
  });
}

async function revokeInvitation(pool, { workspaceId, inviteId, actorUser }) {
  if (!isUuid(inviteId)) {
    throw httpError(404, 'Invitation not found');
  }
  return withTransaction(pool, async (client) => {
    const res = await client.query(
      `UPDATE workspace_invitations
       SET revoked_at = now()
       WHERE id = $1 AND workspace_id = $2 AND accepted_at IS NULL AND revoked_at IS NULL
       RETURNING id, invited_email, role`,
      [inviteId, workspaceId]
    );
    if (res.rowCount === 0) {
      throw httpError(404, 'Pending invitation not found');
    }
    const inv = res.rows[0];

    await recordMembershipEvent(client, {
      workspaceId,
      actorUser,
      action: 'invitation_revoked',
      targetType: 'workspace_invitation',
      targetId: inv.id,
      metadata: { invitedEmail: inv.invited_email.toLowerCase(), role: inv.role },
    });

    return { ok: true, id: inv.id };
  });
}

function notifyCollabRevokeWorkspace(workspaceId, userId, reason) {
  try {
    const collabWs = require('../realtime/collab-ws');
    if (collabWs && typeof collabWs.revokeUserWorkspaceAll === 'function') {
      collabWs.revokeUserWorkspaceAll(workspaceId, userId, reason);
    }
  } catch {
    // ignore if realtime hub not loaded
  }
}

async function updateMember(pool, { workspaceId, targetUserId, actorUser, role, capabilities }) {
  if (!isUuid(targetUserId)) {
    throw httpError(404, 'Workspace member not found');
  }

  const updated = await withTransaction(pool, async (client) => {
    const wsRes = await client.query('SELECT id, kind FROM workspaces WHERE id = $1 FOR UPDATE', [workspaceId]);
    if (wsRes.rowCount === 0) {
      throw httpError(404, 'Workspace not found');
    }
    if (wsRes.rows[0].kind !== 'team') {
      throw httpError(400, 'Cannot modify personal workspace membership');
    }

    const lockedMembers = await client.query(
      `SELECT wm.user_id, wm.role, wm.capabilities, u.status AS user_status
       FROM workspace_memberships wm
       JOIN users u ON u.id = wm.user_id
       WHERE wm.workspace_id = $1
       FOR UPDATE OF wm`,
      [workspaceId]
    );

    const target = lockedMembers.rows.find((r) => r.user_id === targetUserId);
    if (!target) {
      throw httpError(404, 'Workspace member not found');
    }

    const nextRole = role !== undefined ? validateRole(role) : target.role;
    const nextCaps =
      capabilities !== undefined ? validateCapabilitiesOverride(capabilities) : target.capabilities || {};

    if (target.role === 'owner' && nextRole !== 'owner' && target.user_status === 'active') {
      const activeOwners = lockedMembers.rows.filter(
        (r) => r.role === 'owner' && r.user_status === 'active'
      );
      if (activeOwners.filter((o) => o.user_id !== targetUserId).length === 0) {
        throw httpError(409, 'Cannot remove or demote the last active workspace owner');
      }
    }

    const upd = await client.query(
      `UPDATE workspace_memberships
       SET role = $3, capabilities = $4::jsonb, updated_at = now()
       WHERE workspace_id = $1 AND user_id = $2
       RETURNING workspace_id, user_id, role, capabilities, updated_at`,
      [workspaceId, targetUserId, nextRole, JSON.stringify(nextCaps)]
    );

    await recordMembershipEvent(client, {
      workspaceId,
      actorUser,
      action: 'member_updated',
      targetType: 'user',
      targetId: targetUserId,
      metadata: {
        oldRole: target.role,
        newRole: nextRole,
        capabilities: nextCaps,
      },
    });

    const row = upd.rows[0];
    return {
      userId: row.user_id,
      role: row.role,
      capabilities: row.capabilities || {},
      effectiveCapabilities: computeEffectiveCapabilities(row),
      updatedAt: row.updated_at,
    };
  });

  if (!updated.effectiveCapabilities.amendment_drafting) {
    notifyCollabRevokeWorkspace(
      workspaceId,
      targetUserId,
      'Workspace editing privileges were revoked'
    );
  }
  return updated;
}

async function removeMember(pool, { workspaceId, targetUserId, actorUser }) {
  if (!isUuid(targetUserId)) {
    throw httpError(404, 'Workspace member not found');
  }

  const result = await withTransaction(pool, async (client) => {
    const wsRes = await client.query('SELECT id, kind FROM workspaces WHERE id = $1 FOR UPDATE', [workspaceId]);
    if (wsRes.rowCount === 0) {
      throw httpError(404, 'Workspace not found');
    }
    if (wsRes.rows[0].kind !== 'team') {
      throw httpError(400, 'Cannot remove owner from personal workspace');
    }

    const lockedMembers = await client.query(
      `SELECT wm.user_id, wm.role, u.status AS user_status
       FROM workspace_memberships wm
       JOIN users u ON u.id = wm.user_id
       WHERE wm.workspace_id = $1
       FOR UPDATE OF wm`,
      [workspaceId]
    );

    const target = lockedMembers.rows.find((r) => r.user_id === targetUserId);
    if (!target) {
      throw httpError(404, 'Workspace member not found');
    }

    if (target.role === 'owner' && target.user_status === 'active') {
      const activeOwners = lockedMembers.rows.filter(
        (r) => r.role === 'owner' && r.user_status === 'active'
      );
      if (activeOwners.filter((o) => o.user_id !== targetUserId).length === 0) {
        throw httpError(409, 'Cannot remove or demote the last active workspace owner');
      }
    }

    await client.query(
      'DELETE FROM workspace_memberships WHERE workspace_id = $1 AND user_id = $2',
      [workspaceId, targetUserId]
    );

    await client.query(
      `UPDATE user_preferences
       SET active_workspace_id = NULL, updated_at = now()
       WHERE user_id = $1 AND active_workspace_id = $2`,
      [targetUserId, workspaceId]
    );

    await recordMembershipEvent(client, {
      workspaceId,
      actorUser,
      action: 'member_removed',
      targetType: 'user',
      targetId: targetUserId,
      metadata: {
        removedRole: target.role,
      },
    });

    return { ok: true };
  });

  notifyCollabRevokeWorkspace(workspaceId, targetUserId, 'Removed from workspace');
  return result;
}

module.exports = {
  ROLE_CAPABILITIES,
  VALID_ROLES,
  VALID_CAPABILITIES,
  VALID_COLLECTIONS,
  DEFAULT_RELEASE_POLICY,
  hasCapability,
  computeEffectiveCapabilities,
  resolveCollectionPolicy,
  isUuid,
  httpError,
  validateEmail,
  validateRole,
  validateCapabilitiesOverride,
  validateReleasePolicy,
  ensurePersonalWorkspace,
  getMembership,
  assertDocumentAccess,
  listUserWorkspaces,
  createTeamWorkspace,
  updateReleasePolicy,
  listMembers,
  listInvitations,
  listMembershipAuditEvents,
  createInvitation,
  acceptInvitation,
  revokeInvitation,
  updateMember,
  removeMember,
};
