import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { hasPostgresConfig } from './_postgres.js';

export type StorageMode = 'postgres' | 'redis' | 'file' | 'ephemeral';

export class AppHttpError extends Error {
  status: number;
  code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = 'AppHttpError';
    this.status = status;
    this.code = code;
  }
}

export const SERVER_WIB_OFFSET_MS = 7 * 60 * 60 * 1000;

export function pad2Server(n: number): string {
  return String(Math.floor(Math.abs(n))).padStart(2, '0');
}

export function formatServerWibDateTime(ms = Date.now()): string {
  const safeMs = Number.isFinite(ms) ? ms : Date.now();
  const wib = new Date(safeMs + SERVER_WIB_OFFSET_MS);
  const dd = pad2Server(wib.getUTCDate());
  const mm = pad2Server(wib.getUTCMonth() + 1);
  const yyyy = wib.getUTCFullYear();
  const hh = pad2Server(wib.getUTCHours());
  const min = pad2Server(wib.getUTCMinutes());
  const sec = pad2Server(wib.getUTCSeconds());
  return `${dd}/${mm}/${yyyy} ${hh}:${min}:${sec}`;
}

export function todayServerWibISO(ms = Date.now()): string {
  const safeMs = Number.isFinite(ms) ? ms : Date.now();
  const wib = new Date(safeMs + SERVER_WIB_OFFSET_MS);
  const yyyy = wib.getUTCFullYear();
  const mm = pad2Server(wib.getUTCMonth() + 1);
  const dd = pad2Server(wib.getUTCDate());
  return `${yyyy}-${mm}-${dd}`;
}

export function parseServerWibTimestampToMs(val: unknown): number {
  if (typeof val !== 'string') return 0;
  const m = /^(\d{2})\/(\d{2})\/(\d{4})(?:[\sT]+(\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(val.trim());
  if (!m) return 0;
  const dd = Number(m[1]);
  const mm = Number(m[2]) - 1;
  const yyyy = Number(m[3]);
  const hh = Number(m[4] || 0);
  const min = Number(m[5] || 0);
  const sec = Number(m[6] || 0);
  return Date.UTC(yyyy, mm, dd, hh, min, sec) - SERVER_WIB_OFFSET_MS;
}

export function getKvConfig(): { url: string; token: string } | null {
  const candidates: Array<{ url: string; token: string }> = [
    {
      url: String(process.env.KV_REST_API_URL || '').trim(),
      token: String(process.env.KV_REST_API_TOKEN || '').trim(),
    },
    {
      url: String(process.env.UPSTASH_REDIS_REST_URL || '').trim(),
      token: String(process.env.UPSTASH_REDIS_REST_TOKEN || '').trim(),
    },
  ];

  for (const [envKey, envVal] of Object.entries(process.env)) {
    if (!envVal) continue;
    if (envKey.endsWith('_REST_API_URL')) {
      const prefix = envKey.slice(0, -'_REST_API_URL'.length);
      if (prefix === 'KV' || prefix === 'UPSTASH_REDIS') continue;
      const tokenVal = String(process.env[`${prefix}_REST_API_TOKEN`] || '').trim();
      if (tokenVal) {
        candidates.push({ url: String(envVal).trim(), token: tokenVal });
      }
    } else if (envKey.endsWith('_REST_URL')) {
      const prefix = envKey.slice(0, -'_REST_URL'.length);
      if (prefix === 'UPSTASH_REDIS') continue;
      const tokenVal = String(process.env[`${prefix}_REST_TOKEN`] || '').trim();
      if (tokenVal) {
        candidates.push({ url: String(envVal).trim(), token: tokenVal });
      }
    }
  }

  for (const item of candidates) {
    if (!item.url || !item.token) continue;
    try {
      const parsed = new URL(item.url);
      if (parsed.protocol === 'https:') {
        return { url: parsed.toString().replace(/\/+$/, ''), token: item.token };
      }
    } catch {
      // Ignore malformed candidate URL
    }
  }
  return null;
}

export function getStorageMode(): StorageMode {
  if (hasPostgresConfig()) return 'postgres';
  if (getKvConfig()) return 'redis';
  if (process.env.VERCEL) return 'ephemeral';
  return 'file';
}

export async function kvGetJson<T>(key: string): Promise<{ hit: boolean; value: T | null }> {
  const kv = getKvConfig();
  if (!kv) return { hit: false, value: null };
  try {
    const res = await fetch(`${kv.url}/get/${encodeURIComponent(key)}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${kv.token}`,
      },
      cache: 'no-store',
      signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(5000) : undefined,
    });
    if (!res.ok) return { hit: false, value: null };
    const payload = (await res.json()) as { result?: unknown };
    if (payload.result === null || payload.result === undefined) {
      return { hit: true, value: null };
    }
    if (typeof payload.result === 'string') {
      return { hit: true, value: JSON.parse(payload.result) as T };
    }
    return { hit: true, value: payload.result as T };
  } catch {
    return { hit: false, value: null };
  }
}

export async function kvSetJson(key: string, value: unknown): Promise<boolean> {
  const kv = getKvConfig();
  if (!kv) return false;
  try {
    const res = await fetch(`${kv.url}/set/${encodeURIComponent(key)}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${kv.token}`,
        'Content-Type': 'text/plain; charset=utf-8',
      },
      body: JSON.stringify(value),
      signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(5000) : undefined,
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function kvSetNxJson(key: string, value: unknown): Promise<boolean> {
  const kv = getKvConfig();
  if (!kv) return false;
  try {
    const res = await fetch(kv.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${kv.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(['SET', key, JSON.stringify(value), 'NX']),
      signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(5000) : undefined,
    });
    if (!res.ok) return false;
    const payload = (await res.json().catch(() => ({}))) as { result?: unknown };
    return payload.result === 'OK';
  } catch {
    return false;
  }
}

export function resolveDataPaths(primaryFilename: string, tmpFilename: string): [string, string] {
  const baseDir = path.resolve(process.cwd(), '.data');
  const primary = path.resolve(baseDir, primaryFilename);
  if (!primary.startsWith(baseDir + path.sep)) {
    throw new Error('Invalid storage path');
  }
  const tmpBase = path.resolve('/tmp');
  const tmpPath = path.resolve(tmpBase, tmpFilename);
  if (!tmpPath.startsWith(tmpBase + path.sep)) {
    throw new Error('Invalid temporary storage path');
  }
  return [primary, tmpPath];
}

export function readJsonFromPaths<T>(primaryFilename: string, tmpFilename: string): T | null {
  const paths = resolveDataPaths(primaryFilename, tmpFilename);
  for (const filePath of paths) {
    try {
      if (!fs.existsSync(filePath)) continue;
      const raw = fs.readFileSync(filePath, 'utf8');
      return JSON.parse(raw) as T;
    } catch {
      // Ignore unreadable path
    }
  }
  return null;
}

export function writeJsonToPaths(primaryFilename: string, tmpFilename: string, value: unknown): void {
  const [primaryPath, tmpPath] = resolveDataPaths(primaryFilename, tmpFilename);
  const serialized = JSON.stringify(value);
  try {
    fs.mkdirSync(path.dirname(primaryPath), { recursive: true });
    fs.writeFileSync(primaryPath, serialized, { mode: 0o600 });
    return;
  } catch {
    // Fallback to /tmp
  }
  try {
    fs.writeFileSync(tmpPath, serialized, { mode: 0o600 });
  } catch {
    // Keep in memory if read-only
  }
}

export function makeStableId(prefix: string, seed?: string): string {
  if (seed) {
    return `${prefix}_${crypto.createHash('sha1').update(seed).digest('hex').slice(0, 16)}`;
  }
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
}

let sharedMutationQueue: Promise<unknown> = Promise.resolve();

export function runWarehouseMutationSerialized<T>(fn: () => Promise<T>): Promise<T> {
  const next = sharedMutationQueue.then(fn, fn);
  sharedMutationQueue = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}
