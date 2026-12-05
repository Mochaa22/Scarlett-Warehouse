import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import {
  DEFAULT_PERMISSIONS,
  ROLE_PERMISSION_DEFAULTS,
  ensureRelationalSchema,
  getPermissionsForRole,
  type UserRoleKey,
} from './_dbSchema.js';
import { getPool, hasPostgresConfig, pgGetJson, pgSetJson } from './_postgres.js';
import {
  AppHttpError,
  getKvConfig,
  kvGetJson,
  kvSetJson,
  makeStableId,
  readJsonFromPaths,
  writeJsonToPaths,
} from './_storageCore.js';

export type UserStatus = 'active' | 'inactive';

export interface ManagedUserRecord {
  id: string;
  fullName: string;
  email: string;
  passwordHash: string;
  role: UserRoleKey;
  stockkeeperName: string;
  status: UserStatus;
  assignedWarehouses: string[];
  customPermissions: string[];
  tokenVersion: number;
  lastLoginAt: string | null;
  createdBy: string;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
  source?: 'db' | 'primary' | 'env';
}

export interface ManagedUserPublic {
  id: string;
  fullName: string;
  email: string;
  role: UserRoleKey;
  stockkeeperName: string;
  status: UserStatus;
  assignedWarehouses: string[];
  customPermissions: string[];
  effectivePermissions: string[];
  lastLoginAt: string | null;
  createdBy: string;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
  source: 'db' | 'primary' | 'env';
  editable: boolean;
}

export interface UserSessionRecord {
  id: string;
  userId: string;
  email: string;
  tokenVersion: number;
  ipAddress: string;
  userAgent: string;
  revokedAt: string | null;
  expiresAt: string;
  createdAt: string;
  lastSeenAt: string;
}

const USERS_KV_KEY = 'sgp:auth:users_v2';
const SESSIONS_KV_KEY = 'sgp:auth:sessions_v1';

let memoryUsersV2: ManagedUserRecord[] | null = null;
let memorySessionsV1: UserSessionRecord[] | null = null;

export function resetMemoryUserCachesForTests(): void {
  memoryUsersV2 = null;
  memorySessionsV1 = null;
}

export function hashPasswordBcrypt(password: string): string {
  const salt = bcrypt.genSaltSync(10);
  return bcrypt.hashSync(password, salt);
}

export function verifyPasswordAny(candidate: string, storedHash: string): boolean {
  if (!storedHash || typeof candidate !== 'string') return false;
  if (storedHash.startsWith('$2a$') || storedHash.startsWith('$2b$') || storedHash.startsWith('$2y$')) {
    try {
      return bcrypt.compareSync(candidate, storedHash);
    } catch {
      return false;
    }
  }
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, hexDigest] = parts;
  if (!salt || !hexDigest) return false;
  try {
    const expected = Buffer.from(hexDigest, 'hex');
    const actual = crypto.scryptSync(candidate, salt, 64);
    if (expected.length !== actual.length) return false;
    return crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

export function toPublicUser(u: ManagedUserRecord, editable = true): ManagedUserPublic {
  return {
    id: u.id,
    fullName: u.fullName,
    email: u.email,
    role: u.role,
    stockkeeperName: u.stockkeeperName,
    status: u.status,
    assignedWarehouses: Array.isArray(u.assignedWarehouses) ? u.assignedWarehouses : [],
    customPermissions: Array.isArray(u.customPermissions) ? u.customPermissions : [],
    effectivePermissions: getPermissionsForRole(u.role, u.customPermissions),
    lastLoginAt: u.lastLoginAt || null,
    createdBy: u.createdBy || 'system',
    updatedBy: u.updatedBy || 'system',
    createdAt: u.createdAt,
    updatedAt: u.updatedAt,
    source: u.source || 'db',
    editable,
  };
}

function sanitizeStoredUser(raw: unknown): ManagedUserRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Partial<ManagedUserRecord>;
  const email = typeof r.email === 'string' ? r.email.trim().toLowerCase() : '';
  const passwordHash = typeof r.passwordHash === 'string' ? r.passwordHash : '';
  if (!email.includes('@') || !passwordHash) return null;
  const role: UserRoleKey =
    r.role === 'super_admin' || r.role === 'admin' ? r.role : 'stockkeeper';
  const status: UserStatus = r.status === 'inactive' ? 'inactive' : 'active';
  const now = new Date().toISOString();
  const fullName =
    typeof r.fullName === 'string' && r.fullName.trim()
      ? r.fullName.trim()
      : email.split('@')[0];
  return {
    id: typeof r.id === 'string' && r.id.trim() ? r.id.trim() : makeStableId('usr', email),
    fullName,
    email,
    passwordHash,
    role,
    stockkeeperName:
      typeof r.stockkeeperName === 'string'
        ? r.stockkeeperName.trim()
        : role === 'stockkeeper'
          ? fullName
          : '',
    status,
    assignedWarehouses: Array.isArray(r.assignedWarehouses)
      ? r.assignedWarehouses.map((x) => String(x || '').trim()).filter(Boolean)
      : [],
    customPermissions: Array.isArray(r.customPermissions)
      ? r.customPermissions.map((x) => String(x || '').trim()).filter(Boolean)
      : [],
    tokenVersion:
      typeof r.tokenVersion === 'number' && Number.isFinite(r.tokenVersion) && r.tokenVersion >= 1
        ? Math.floor(r.tokenVersion)
        : 1,
    lastLoginAt: typeof r.lastLoginAt === 'string' ? r.lastLoginAt : null,
    createdBy: typeof r.createdBy === 'string' && r.createdBy.trim() ? r.createdBy.trim() : 'system',
    updatedBy: typeof r.updatedBy === 'string' && r.updatedBy.trim() ? r.updatedBy.trim() : 'system',
    createdAt: typeof r.createdAt === 'string' ? r.createdAt : now,
    updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : now,
    source: r.source || 'db',
  };
}

function mapPgUserRow(row: Record<string, unknown>): ManagedUserRecord {
  const roleRaw = String(row.role || 'stockkeeper');
  const role: UserRoleKey =
    roleRaw === 'super_admin' || roleRaw === 'admin' ? roleRaw : 'stockkeeper';
  const status: UserStatus = row.status === 'inactive' ? 'inactive' : 'active';
  const parseArr = (val: unknown): string[] => {
    if (Array.isArray(val)) return val.map((x) => String(x || '').trim()).filter(Boolean);
    if (typeof val === 'string') {
      try {
        const p = JSON.parse(val);
        return Array.isArray(p) ? p.map((x) => String(x || '').trim()).filter(Boolean) : [];
      } catch {
        return [];
      }
    }
    return [];
  };
  return {
    id: String(row.id),
    fullName: String(row.full_name || ''),
    email: String(row.email || '').toLowerCase(),
    passwordHash: String(row.password_hash || ''),
    role,
    stockkeeperName: String(row.stockkeeper_name || ''),
    status,
    assignedWarehouses: parseArr(row.assigned_warehouses),
    customPermissions: parseArr(row.custom_permissions),
    tokenVersion: Number(row.token_version || 1),
    lastLoginAt: row.last_login_at ? new Date(String(row.last_login_at)).toISOString() : null,
    createdBy: String(row.created_by || 'system'),
    updatedBy: String(row.updated_by || 'system'),
    createdAt: row.created_at ? new Date(String(row.created_at)).toISOString() : new Date().toISOString(),
    updatedAt: row.updated_at ? new Date(String(row.updated_at)).toISOString() : new Date().toISOString(),
    source: 'db',
  };
}

async function readManagedUsersKvOrFile(): Promise<ManagedUserRecord[]> {
  let rawList: unknown = null;
  if (getKvConfig()) {
    const kvRes = await kvGetJson<unknown>(USERS_KV_KEY);
    if (!kvRes.hit) throw new AppHttpError(503, 'Koneksi Redis / KV gagal saat membaca data user.');
    rawList = kvRes.value;
  } else if (memoryUsersV2) {
    return memoryUsersV2;
  } else {
    rawList = readJsonFromPaths<unknown>('users-v2.json', 'sgp-users-v2.json');
  }

  const out: ManagedUserRecord[] = [];
  const seen = new Set<string>();
  if (Array.isArray(rawList)) {
    for (const item of rawList) {
      const cleaned = sanitizeStoredUser(item);
      if (cleaned && !seen.has(cleaned.email)) {
        seen.add(cleaned.email);
        out.push(cleaned);
      }
    }
  }

  // Merge legacy keys transparently on first read if absent from users_v2
  let legacyPrimary: { email?: string; passwordHash?: string; updatedAt?: string } | null = null;
  let legacyOps: unknown = null;
  if (getKvConfig()) {
    const [p, ops] = await Promise.all([
      kvGetJson<{ email?: string; passwordHash?: string; updatedAt?: string }>('sgp:auth:primary'),
      kvGetJson<unknown>('sgp:auth:users'),
    ]);
    legacyPrimary = p.value;
    legacyOps = ops.value;
  } else {
    legacyPrimary = readJsonFromPaths('auth-config.json', 'sgp-auth-config.json');
    legacyOps = readJsonFromPaths('operator-users.json', 'sgp-operator-users.json');
  }

  let migratedAny = false;
  if (legacyPrimary && typeof legacyPrimary.email === 'string' && typeof legacyPrimary.passwordHash === 'string') {
    const em = legacyPrimary.email.trim().toLowerCase();
    if (em.includes('@') && !seen.has(em)) {
      const now = new Date().toISOString();
      out.push({
        id: makeStableId('usr', em),
        fullName: em.split('@')[0] || 'Primary Admin',
        email: em,
        passwordHash: legacyPrimary.passwordHash,
        role: 'super_admin',
        stockkeeperName: 'Admin Utama',
        status: 'active',
        assignedWarehouses: [],
        customPermissions: [],
        tokenVersion: 1,
        lastLoginAt: null,
        createdBy: 'migration',
        updatedBy: 'migration',
        createdAt: legacyPrimary.updatedAt || now,
        updatedAt: legacyPrimary.updatedAt || now,
        source: 'primary',
      });
      seen.add(em);
      migratedAny = true;
    }
  }
  if (Array.isArray(legacyOps)) {
    for (const item of legacyOps) {
      if (!item || typeof item !== 'object') continue;
      const r = item as { email?: string; name?: string; passwordHash?: string; createdAt?: string; updatedAt?: string };
      const em = String(r.email || '').trim().toLowerCase();
      if (!em.includes('@') || !r.passwordHash || seen.has(em)) continue;
      const now = new Date().toISOString();
      const name = String(r.name || '').trim() || em.split('@')[0];
      out.push({
        id: makeStableId('usr', em),
        fullName: name,
        email: em,
        passwordHash: r.passwordHash,
        role: 'stockkeeper',
        stockkeeperName: name,
        status: 'active',
        assignedWarehouses: [],
        customPermissions: [],
        tokenVersion: 1,
        lastLoginAt: null,
        createdBy: 'migration',
        updatedBy: 'migration',
        createdAt: r.createdAt || now,
        updatedAt: r.updatedAt || now,
        source: 'db',
      });
      seen.add(em);
      migratedAny = true;
    }
  }

  memoryUsersV2 = out;
  if (migratedAny) {
    await writeManagedUsersKvOrFile(out);
  }
  return out;
}

async function writeManagedUsersKvOrFile(users: ManagedUserRecord[]): Promise<void> {
  if (getKvConfig()) {
    const ok = await kvSetJson(USERS_KV_KEY, users);
    if (!ok) throw new AppHttpError(503, 'Gagal menyimpan daftar pengguna ke Redis / KV.');
    memoryUsersV2 = users;
    return;
  }
  memoryUsersV2 = users;
  writeJsonToPaths('users-v2.json', 'sgp-users-v2.json', users);
}

export async function listManagedUsers(): Promise<ManagedUserRecord[]> {
  if (hasPostgresConfig()) {
    await ensureRelationalSchema();
    const pool = getPool();
    if (!pool) throw new AppHttpError(503, 'Koneksi PostgreSQL tidak tersedia.');
    const res = await pool.query<Record<string, unknown>>(
      `SELECT id, full_name, email, password_hash, role, stockkeeper_name, status,
              assigned_warehouses, custom_permissions, token_version, last_login_at,
              created_by, updated_by, created_at, updated_at
       FROM users
       ORDER BY created_at DESC`
    );
    return res.rows.map(mapPgUserRow);
  }
  return readManagedUsersKvOrFile();
}

export async function findManagedUserByEmail(email: string): Promise<ManagedUserRecord | null> {
  const emailLower = email.trim().toLowerCase();
  if (!emailLower) return null;
  if (hasPostgresConfig()) {
    await ensureRelationalSchema();
    const pool = getPool();
    if (!pool) throw new AppHttpError(503, 'Koneksi PostgreSQL tidak tersedia.');
    const res = await pool.query<Record<string, unknown>>(
      `SELECT id, full_name, email, password_hash, role, stockkeeper_name, status,
              assigned_warehouses, custom_permissions, token_version, last_login_at,
              created_by, updated_by, created_at, updated_at
       FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1`,
      [emailLower]
    );
    return res.rows.length ? mapPgUserRow(res.rows[0]) : null;
  }
  const all = await readManagedUsersKvOrFile();
  return all.find((u) => u.email.toLowerCase() === emailLower) || null;
}

export async function findManagedUserById(id: string): Promise<ManagedUserRecord | null> {
  const cleanId = id.trim();
  if (!cleanId) return null;
  if (hasPostgresConfig()) {
    await ensureRelationalSchema();
    const pool = getPool();
    if (!pool) throw new AppHttpError(503, 'Koneksi PostgreSQL tidak tersedia.');
    const res = await pool.query<Record<string, unknown>>(
      `SELECT id, full_name, email, password_hash, role, stockkeeper_name, status,
              assigned_warehouses, custom_permissions, token_version, last_login_at,
              created_by, updated_by, created_at, updated_at
       FROM users WHERE id = $1 LIMIT 1`,
      [cleanId]
    );
    return res.rows.length ? mapPgUserRow(res.rows[0]) : null;
  }
  const all = await readManagedUsersKvOrFile();
  return all.find((u) => u.id === cleanId) || null;
}

async function syncLegacyOperatorsMirror(allUsers: ManagedUserRecord[]): Promise<void> {
  const mirror = allUsers
    .filter((u) => u.status === 'active')
    .map((u) => ({
      email: u.email,
      name: u.stockkeeperName || u.fullName,
      passwordHash: u.passwordHash,
      role: u.role,
      createdAt: u.createdAt,
      updatedAt: u.updatedAt,
    }));
  if (hasPostgresConfig()) {
    await pgSetJson('sgp:auth:users', mirror).catch(() => {});
  } else if (getKvConfig()) {
    await kvSetJson('sgp:auth:users', mirror).catch(() => {});
  } else {
    writeJsonToPaths('operator-users.json', 'sgp-operator-users.json', mirror);
  }
}

export async function createManagedUser(input: {
  fullName: string;
  email: string;
  password: string;
  role: UserRoleKey;
  stockkeeperName?: string;
  status?: UserStatus;
  assignedWarehouses?: string[];
  customPermissions?: string[];
  actorEmail: string;
  idSeed?: string;
}): Promise<ManagedUserRecord> {
  const emailLower = input.email.trim().toLowerCase();
  const fullName = input.fullName.trim();
  const role: UserRoleKey = input.role;
  const stockkeeperName =
    typeof input.stockkeeperName === 'string' && input.stockkeeperName.trim()
      ? input.stockkeeperName.trim()
      : role === 'stockkeeper'
        ? fullName
        : '';
  const status: UserStatus = input.status === 'inactive' ? 'inactive' : 'active';
  const assignedWarehouses = Array.isArray(input.assignedWarehouses)
    ? input.assignedWarehouses.map((x) => x.trim()).filter(Boolean)
    : [];
  const customPermissions = Array.isArray(input.customPermissions)
    ? input.customPermissions.map((x) => x.trim()).filter(Boolean)
    : [];
  const passwordHash = hashPasswordBcrypt(input.password);
  const id = input.idSeed ? makeStableId('usr', input.idSeed) : makeStableId('usr');
  const now = new Date().toISOString();

  if (hasPostgresConfig()) {
    await ensureRelationalSchema();
    const pool = getPool();
    if (!pool) throw new AppHttpError(503, 'Koneksi PostgreSQL tidak tersedia.');
    try {
      const res = await pool.query<Record<string, unknown>>(
        `INSERT INTO users (
           id, full_name, email, password_hash, role, stockkeeper_name, status,
           assigned_warehouses, custom_permissions, token_version, created_by, updated_by,
           created_at, updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,1,$10,$10,NOW(),NOW())
         RETURNING id, full_name, email, password_hash, role, stockkeeper_name, status,
                   assigned_warehouses, custom_permissions, token_version, last_login_at,
                   created_by, updated_by, created_at, updated_at`,
        [
          id,
          fullName,
          emailLower,
          passwordHash,
          role,
          stockkeeperName,
          status,
          JSON.stringify(assignedWarehouses),
          JSON.stringify(customPermissions),
          input.actorEmail,
        ]
      );
      const created = mapPgUserRow(res.rows[0]);
      void listManagedUsers().then(syncLegacyOperatorsMirror).catch(() => {});
      return created;
    } catch (err: unknown) {
      const code = (err as { code?: string })?.code;
      if (code === '23505') {
        throw new AppHttpError(409, 'Email tersebut sudah terdaftar pada akun lain.');
      }
      throw err;
    }
  }

  const users = await readManagedUsersKvOrFile();
  if (users.some((u) => u.email.toLowerCase() === emailLower)) {
    throw new AppHttpError(409, 'Email tersebut sudah terdaftar pada akun lain.');
  }
  const created: ManagedUserRecord = {
    id,
    fullName,
    email: emailLower,
    passwordHash,
    role,
    stockkeeperName,
    status,
    assignedWarehouses,
    customPermissions,
    tokenVersion: 1,
    lastLoginAt: null,
    createdBy: input.actorEmail,
    updatedBy: input.actorEmail,
    createdAt: now,
    updatedAt: now,
    source: 'db',
  };
  const next = [created, ...users];
  await writeManagedUsersKvOrFile(next);
  await syncLegacyOperatorsMirror(next);
  return created;
}

export async function updateManagedUser(
  id: string,
  patch: {
    fullName?: string;
    email?: string;
    role?: UserRoleKey;
    stockkeeperName?: string;
    status?: UserStatus;
    assignedWarehouses?: string[];
    customPermissions?: string[];
    actorEmail: string;
  }
): Promise<{ before: ManagedUserRecord; after: ManagedUserRecord }> {
  const existing = await findManagedUserById(id);
  if (!existing) {
    throw new AppHttpError(404, 'User tidak ditemukan.');
  }

  const nextEmail = patch.email !== undefined ? patch.email.trim().toLowerCase() : existing.email;
  const nextFullName = patch.fullName !== undefined ? patch.fullName.trim() : existing.fullName;
  const nextRole: UserRoleKey = patch.role !== undefined ? patch.role : existing.role;
  const nextStockkeeper =
    patch.stockkeeperName !== undefined
      ? patch.stockkeeperName.trim()
      : nextRole === 'stockkeeper' && !existing.stockkeeperName
        ? nextFullName
        : existing.stockkeeperName;
  const nextStatus: UserStatus = patch.status !== undefined ? patch.status : existing.status;
  const nextWh =
    patch.assignedWarehouses !== undefined
      ? patch.assignedWarehouses.map((x) => x.trim()).filter(Boolean)
      : existing.assignedWarehouses;
  const nextPerms =
    patch.customPermissions !== undefined
      ? patch.customPermissions.map((x) => x.trim()).filter(Boolean)
      : existing.customPermissions;

  const shouldBumpVersion =
    nextStatus === 'inactive' || nextRole !== existing.role || nextEmail !== existing.email;
  const nextTokenVersion = shouldBumpVersion ? existing.tokenVersion + 1 : existing.tokenVersion;

  if (hasPostgresConfig()) {
    await ensureRelationalSchema();
    const pool = getPool();
    if (!pool) throw new AppHttpError(503, 'Koneksi PostgreSQL tidak tersedia.');
    try {
      const res = await pool.query<Record<string, unknown>>(
        `UPDATE users
         SET full_name = $2,
             email = $3,
             role = $4,
             stockkeeper_name = $5,
             status = $6,
             assigned_warehouses = $7::jsonb,
             custom_permissions = $8::jsonb,
             token_version = $9,
             updated_by = $10,
             updated_at = NOW()
         WHERE id = $1
         RETURNING id, full_name, email, password_hash, role, stockkeeper_name, status,
                   assigned_warehouses, custom_permissions, token_version, last_login_at,
                   created_by, updated_by, created_at, updated_at`,
        [
          id,
          nextFullName,
          nextEmail,
          nextRole,
          nextStockkeeper,
          nextStatus,
          JSON.stringify(nextWh),
          JSON.stringify(nextPerms),
          nextTokenVersion,
          patch.actorEmail,
        ]
      );
      if (shouldBumpVersion) {
        await revokeAllUserSessions(id);
      }
      const after = mapPgUserRow(res.rows[0]);
      void listManagedUsers().then(syncLegacyOperatorsMirror).catch(() => {});
      return { before: existing, after };
    } catch (err: unknown) {
      const code = (err as { code?: string })?.code;
      if (code === '23505') {
        throw new AppHttpError(409, 'Email sudah digunakan oleh user lain.');
      }
      throw err;
    }
  }

  const users = await readManagedUsersKvOrFile();
  if (
    nextEmail !== existing.email &&
    users.some((u) => u.id !== id && u.email.toLowerCase() === nextEmail)
  ) {
    throw new AppHttpError(409, 'Email sudah digunakan oleh user lain.');
  }
  const now = new Date().toISOString();
  const after: ManagedUserRecord = {
    ...existing,
    fullName: nextFullName,
    email: nextEmail,
    role: nextRole,
    stockkeeperName: nextStockkeeper,
    status: nextStatus,
    assignedWarehouses: nextWh,
    customPermissions: nextPerms,
    tokenVersion: nextTokenVersion,
    updatedBy: patch.actorEmail,
    updatedAt: now,
  };
  const next = users.map((u) => (u.id === id ? after : u));
  await writeManagedUsersKvOrFile(next);
  if (shouldBumpVersion) {
    await revokeAllUserSessions(id);
  }
  await syncLegacyOperatorsMirror(next);
  return { before: existing, after };
}

export async function resetManagedUserPassword(
  id: string,
  newPassword: string,
  actorEmail: string
): Promise<ManagedUserRecord> {
  const existing = await findManagedUserById(id);
  if (!existing) throw new AppHttpError(404, 'User tidak ditemukan.');
  const passwordHash = hashPasswordBcrypt(newPassword);

  if (hasPostgresConfig()) {
    await ensureRelationalSchema();
    const pool = getPool();
    if (!pool) throw new AppHttpError(503, 'Koneksi PostgreSQL tidak tersedia.');
    const res = await pool.query<Record<string, unknown>>(
      `UPDATE users
       SET password_hash = $2,
           token_version = token_version + 1,
           updated_by = $3,
           updated_at = NOW()
       WHERE id = $1
       RETURNING id, full_name, email, password_hash, role, stockkeeper_name, status,
                 assigned_warehouses, custom_permissions, token_version, last_login_at,
                 created_by, updated_by, created_at, updated_at`,
      [id, passwordHash, actorEmail]
    );
    await revokeAllUserSessions(id);
    const updated = mapPgUserRow(res.rows[0]);
    void listManagedUsers().then(syncLegacyOperatorsMirror).catch(() => {});
    return updated;
  }

  const users = await readManagedUsersKvOrFile();
  const after: ManagedUserRecord = {
    ...existing,
    passwordHash,
    tokenVersion: existing.tokenVersion + 1,
    updatedBy: actorEmail,
    updatedAt: new Date().toISOString(),
  };
  const next = users.map((u) => (u.id === id ? after : u));
  await writeManagedUsersKvOrFile(next);
  await revokeAllUserSessions(id);
  await syncLegacyOperatorsMirror(next);
  return after;
}

export async function recordUserSessionLogin(params: {
  userId: string;
  email: string;
  tokenVersion: number;
  expiresAtMs: number;
  ipAddress: string;
  userAgent: string;
}): Promise<string> {
  const sid = makeStableId('ses');
  const nowIso = new Date().toISOString();
  const expIso = new Date(params.expiresAtMs).toISOString();

  if (hasPostgresConfig()) {
    await ensureRelationalSchema();
    const pool = getPool();
    if (pool) {
      await pool.query(
        `INSERT INTO user_sessions (id, user_id, email, token_version, ip_address, user_agent, expires_at, created_at, last_seen_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,NOW(),NOW())`,
        [sid, params.userId, params.email, params.tokenVersion, params.ipAddress, params.userAgent, expIso]
      ).catch(() => {});
      await pool.query(`UPDATE users SET last_login_at = NOW() WHERE id = $1`, [params.userId]).catch(() => {});
      return sid;
    }
  }

  const current = await readSessionsKvOrFile();
  const rec: UserSessionRecord = {
    id: sid,
    userId: params.userId,
    email: params.email,
    tokenVersion: params.tokenVersion,
    ipAddress: params.ipAddress,
    userAgent: params.userAgent,
    revokedAt: null,
    expiresAt: expIso,
    createdAt: nowIso,
    lastSeenAt: nowIso,
  };
  const next = [rec, ...current.filter((s) => new Date(s.expiresAt).getTime() > Date.now())].slice(0, 500);
  await writeSessionsKvOrFile(next);

  const users = await readManagedUsersKvOrFile();
  const updated = users.map((u) => (u.id === params.userId ? { ...u, lastLoginAt: nowIso } : u));
  await writeManagedUsersKvOrFile(updated).catch(() => {});
  return sid;
}

export async function isUserSessionValid(sid: string | undefined, email: string, tokenVersion?: number): Promise<boolean> {
  if (!sid) return true;
  if (hasPostgresConfig()) {
    await ensureRelationalSchema();
    const pool = getPool();
    if (!pool) return true;
    const res = await pool.query<{ revoked_at: unknown; expires_at: unknown; token_version: number }>(
      `SELECT s.revoked_at, s.expires_at, u.token_version
       FROM user_sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.id = $1 AND LOWER(s.email) = LOWER($2) LIMIT 1`,
      [sid, email]
    );
    if (!res.rows.length) return false;
    const row = res.rows[0];
    if (row.revoked_at) return false;
    if (new Date(String(row.expires_at)).getTime() <= Date.now()) return false;
    if (typeof tokenVersion === 'number' && row.token_version !== tokenVersion) return false;
    return true;
  }
  const list = await readSessionsKvOrFile();
  const hit = list.find((s) => s.id === sid && s.email.toLowerCase() === email.toLowerCase());
  if (!hit) return false;
  if (hit.revokedAt) return false;
  if (new Date(hit.expiresAt).getTime() <= Date.now()) return false;
  if (typeof tokenVersion === 'number' && hit.tokenVersion !== tokenVersion) return false;
  return true;
}

export async function revokeSessionById(sid: string): Promise<void> {
  if (!sid) return;
  if (hasPostgresConfig()) {
    const pool = getPool();
    if (pool) {
      await ensureRelationalSchema().catch(() => {});
      await pool.query(`UPDATE user_sessions SET revoked_at = NOW() WHERE id = $1`, [sid]).catch(() => {});
      return;
    }
  }
  const list = await readSessionsKvOrFile();
  const nowIso = new Date().toISOString();
  await writeSessionsKvOrFile(list.map((s) => (s.id === sid ? { ...s, revokedAt: nowIso } : s)));
}

export async function revokeAllUserSessions(userId: string): Promise<void> {
  if (!userId) return;
  if (hasPostgresConfig()) {
    const pool = getPool();
    if (pool) {
      await ensureRelationalSchema().catch(() => {});
      await pool.query(
        `UPDATE user_sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL`,
        [userId]
      ).catch(() => {});
      return;
    }
  }
  const list = await readSessionsKvOrFile();
  const nowIso = new Date().toISOString();
  await writeSessionsKvOrFile(
    list.map((s) => (s.userId === userId && !s.revokedAt ? { ...s, revokedAt: nowIso } : s))
  );
}

async function readSessionsKvOrFile(): Promise<UserSessionRecord[]> {
  if (getKvConfig()) {
    const kv = await kvGetJson<UserSessionRecord[]>(SESSIONS_KV_KEY);
    if (kv.hit && Array.isArray(kv.value)) {
      memorySessionsV1 = kv.value;
      return kv.value;
    }
    return memorySessionsV1 || [];
  }
  if (memorySessionsV1) return memorySessionsV1;
  const disk = readJsonFromPaths<UserSessionRecord[]>('sessions-v1.json', 'sgp-sessions-v1.json');
  memorySessionsV1 = Array.isArray(disk) ? disk : [];
  return memorySessionsV1;
}

async function writeSessionsKvOrFile(list: UserSessionRecord[]): Promise<void> {
  if (getKvConfig()) {
    await kvSetJson(SESSIONS_KV_KEY, list);
    memorySessionsV1 = list;
    return;
  }
  memorySessionsV1 = list;
  writeJsonToPaths('sessions-v1.json', 'sgp-sessions-v1.json', list);
}

export function getRolePermissionMatrix() {
  return {
    roles: [
      { name: 'super_admin' as UserRoleKey, label: 'Super Admin', permissions: ROLE_PERMISSION_DEFAULTS.super_admin },
      { name: 'admin' as UserRoleKey, label: 'Admin', permissions: ROLE_PERMISSION_DEFAULTS.admin },
      { name: 'stockkeeper' as UserRoleKey, label: 'Stockkeeper', permissions: ROLE_PERMISSION_DEFAULTS.stockkeeper },
    ],
    permissions: DEFAULT_PERMISSIONS,
  };
}
