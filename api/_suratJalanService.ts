import {
  computeSnapshotDelta,
  type DeltaLogEntry,
} from './_delta.js';
import { ensureRelationalSchema, type UserRoleKey } from './_dbSchema.js';
import { getPool, hasPostgresConfig, withPgTransaction } from './_postgres.js';
import {
  computeWarehouseAvailableBalances,
  invalidateServerStockIndexCache,
  normBarcode,
  normLoc,
  normSku,
  stockKey,
} from './_stockEngine.js';
import {
  AppHttpError,
  formatServerWibDateTime,
  getKvConfig,
  kvGetJson,
  kvSetJson,
  makeStableId,
  readJsonFromPaths,
  runWarehouseMutationSerialized,
  todayServerWibISO,
  writeJsonToPaths,
} from './_storageCore.js';

export type SuratJalanJenis = 'OUT' | 'IN';
export type SuratJalanStatus = 'DRAFT' | 'READY' | 'IN_TRANSIT' | 'COMPLETED' | 'CANCELLED';

export interface SuratJalanItemDTO {
  id: string;
  suratJalanId: string;
  lineNo: number;
  barcode: string;
  sku: string;
  namaBarang: string;
  lokasi: string;
  qty: number;
  satuan: string;
  expDate: string;
  keterangan: string;
  availableQtySnapshot: number | null;
}

export interface SuratJalanStatusHistoryDTO {
  id: string;
  suratJalanId: string;
  fromStatus: string | null;
  toStatus: SuratJalanStatus;
  note: string;
  actorUserId: string;
  actorName: string;
  actorEmail: string;
  actorRole: string;
  createdAt: string;
  createdAtWib: string;
}

export interface SuratJalanDocDTO {
  id: string;
  warehouseId: string;
  sjNumber: string;
  jenis: SuratJalanJenis;
  tanggalSj: string;
  nomorPo: string;
  noSjSupplier: string;
  supplierOrTujuan: string;
  assignedUserId: string;
  assignedName: string;
  driverName: string;
  vehiclePlate: string;
  notes: string;
  status: SuratJalanStatus;
  cancelReason: string;
  totalItems: number;
  totalQty: number;
  stockPostedAt: string | null;
  stockPostRevision: number | null;
  createdByUserId: string;
  createdByName: string;
  createdByEmail: string;
  updatedByUserId: string;
  updatedByName: string;
  processedByUserId: string;
  processedByName: string;
  completedAt: string | null;
  cancelledAt: string | null;
  createdAt: string;
  updatedAt: string;
  createdAtWib: string;
  updatedAtWib: string;
  items?: SuratJalanItemDTO[];
  statusHistory?: SuratJalanStatusHistoryDTO[];
  linkedTransactions?: Array<Record<string, unknown>>;
}

export interface SuratJalanActor {
  userId: string;
  email: string;
  fullName: string;
  stockkeeperName: string;
  role: UserRoleKey;
}

export interface SuratJalanLineInput {
  barcode?: string;
  sku: string;
  namaBarang?: string;
  lokasi?: string;
  qty: number;
  satuan?: string;
  expDate?: string;
  keterangan?: string;
}

export interface CreateSuratJalanInput {
  warehouseId: string;
  jenis: SuratJalanJenis;
  tanggalSj?: string;
  nomorPo?: string;
  noSjSupplier?: string;
  supplierOrTujuan: string;
  assignedUserId?: string;
  assignedName?: string;
  driverName?: string;
  vehiclePlate?: string;
  notes?: string;
  initialStatus?: 'DRAFT' | 'READY';
  items: SuratJalanLineInput[];
}

export interface SharedWarehouseStateLike {
  revision: number;
  updatedAt: number;
  updatedBy: string;
  warehousesMeta: Array<{ id: string; nama: string; legacy?: boolean }>;
  warehouses: Record<string, Record<string, unknown>>;
}

const SJ_DOCS_KV_KEY = 'sgp:sj:docs_v1';
const SJ_SEQ_KV_KEY = 'sgp:sj:seq_v1';
const SJ_TX_KV_KEY = 'sgp:activity:stock_tx_v1';
const MAX_DELTA_ENTRIES = 180;
const MAX_AUDIT_LOGS = 1500;

let memorySjDocs: SuratJalanDocDTO[] | null = null;
let memorySjSeqs: Record<string, number> | null = null;
let memoryStockTxs: Array<Record<string, unknown>> | null = null;

export function resetSuratJalanCachesForTests(): void {
  memorySjDocs = null;
  memorySjSeqs = null;
  memoryStockTxs = null;
}

function toWibFromIsoOrNow(iso: string | null | undefined, fallbackMs = Date.now()): string {
  if (!iso) return formatServerWibDateTime(fallbackMs);
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? formatServerWibDateTime(ms) : formatServerWibDateTime(fallbackMs);
}

function isStockkeeperAssignedToDoc(doc: SuratJalanDocDTO, actor: SuratJalanActor): boolean {
  if (actor.role !== 'stockkeeper') return true;
  if (doc.assignedUserId && actor.userId && doc.assignedUserId === actor.userId) return true;
  if (doc.createdByUserId && actor.userId && doc.createdByUserId === actor.userId) return true;
  if (doc.createdByEmail && actor.email && doc.createdByEmail.toLowerCase() === actor.email.toLowerCase()) return true;
  const skLower = (actor.stockkeeperName || actor.fullName || '').trim().toLowerCase();
  if (skLower && doc.assignedName && doc.assignedName.trim().toLowerCase() === skLower) return true;
  return false;
}

function mapPgHeaderRow(r: Record<string, unknown>): SuratJalanDocDTO {
  const createdAt = r.created_at ? new Date(String(r.created_at)).toISOString() : new Date().toISOString();
  const updatedAt = r.updated_at ? new Date(String(r.updated_at)).toISOString() : createdAt;
  const tanggalSjRaw = r.tanggal_sj instanceof Date
    ? r.tanggal_sj.toISOString().slice(0, 10)
    : String(r.tanggal_sj || '').slice(0, 10);
  return {
    id: String(r.id),
    warehouseId: String(r.warehouse_id || 'gp1'),
    sjNumber: String(r.sj_number),
    jenis: String(r.jenis) === 'IN' ? 'IN' : 'OUT',
    tanggalSj: tanggalSjRaw || todayServerWibISO(),
    nomorPo: String(r.nomor_po || ''),
    noSjSupplier: String(r.no_sj_supplier || ''),
    supplierOrTujuan: String(r.supplier_or_tujuan || ''),
    assignedUserId: String(r.assigned_user_id || ''),
    assignedName: String(r.assigned_name || ''),
    driverName: String(r.driver_name || ''),
    vehiclePlate: String(r.vehicle_plate || ''),
    notes: String(r.notes || ''),
    status: (String(r.status || 'DRAFT') as SuratJalanStatus),
    cancelReason: String(r.cancel_reason || ''),
    totalItems: Number(r.total_items || 0),
    totalQty: Number(r.total_qty || 0),
    stockPostedAt: r.stock_posted_at ? new Date(String(r.stock_posted_at)).toISOString() : null,
    stockPostRevision: r.stock_post_revision !== null && r.stock_post_revision !== undefined ? Number(r.stock_post_revision) : null,
    createdByUserId: String(r.created_by_user_id || ''),
    createdByName: String(r.created_by_name || ''),
    createdByEmail: String(r.created_by_email || ''),
    updatedByUserId: String(r.updated_by_user_id || ''),
    updatedByName: String(r.updated_by_name || ''),
    processedByUserId: String(r.processed_by_user_id || ''),
    processedByName: String(r.processed_by_name || ''),
    completedAt: r.completed_at ? new Date(String(r.completed_at)).toISOString() : null,
    cancelledAt: r.cancelled_at ? new Date(String(r.cancelled_at)).toISOString() : null,
    createdAt,
    updatedAt,
    createdAtWib: toWibFromIsoOrNow(createdAt),
    updatedAtWib: toWibFromIsoOrNow(updatedAt),
  };
}

function mapPgItemRow(r: Record<string, unknown>): SuratJalanItemDTO {
  return {
    id: String(r.id),
    suratJalanId: String(r.surat_jalan_id),
    lineNo: Number(r.line_no || 1),
    barcode: String(r.barcode || ''),
    sku: String(r.sku || ''),
    namaBarang: String(r.nama_barang || ''),
    lokasi: String(r.lokasi || ''),
    qty: Number(r.qty || 0),
    satuan: String(r.satuan || 'PCS'),
    expDate: String(r.exp_date || ''),
    keterangan: String(r.keterangan || ''),
    availableQtySnapshot:
      r.available_qty_snapshot !== null && r.available_qty_snapshot !== undefined
        ? Number(r.available_qty_snapshot)
        : null,
  };
}

function mapPgHistoryRow(r: Record<string, unknown>): SuratJalanStatusHistoryDTO {
  const createdAt = r.created_at ? new Date(String(r.created_at)).toISOString() : new Date().toISOString();
  return {
    id: String(r.id),
    suratJalanId: String(r.surat_jalan_id),
    fromStatus: r.from_status ? String(r.from_status) : null,
    toStatus: String(r.to_status) as SuratJalanStatus,
    note: String(r.note || ''),
    actorUserId: String(r.actor_user_id || ''),
    actorName: String(r.actor_name || ''),
    actorEmail: String(r.actor_email || ''),
    actorRole: String(r.actor_role || ''),
    createdAt,
    createdAtWib: toWibFromIsoOrNow(createdAt),
  };
}

async function readSjDocsKvOrFile(): Promise<SuratJalanDocDTO[]> {
  if (getKvConfig()) {
    const res = await kvGetJson<SuratJalanDocDTO[]>(SJ_DOCS_KV_KEY);
    if (!res.hit) throw new AppHttpError(503, 'Koneksi Redis / KV gagal saat membaca Surat Jalan.');
    memorySjDocs = Array.isArray(res.value) ? res.value : [];
    return memorySjDocs;
  }
  if (memorySjDocs) return memorySjDocs;
  const disk = readJsonFromPaths<SuratJalanDocDTO[]>('sj-docs.json', 'sgp-sj-docs.json');
  memorySjDocs = Array.isArray(disk) ? disk : [];
  return memorySjDocs;
}

async function writeSjDocsKvOrFile(docs: SuratJalanDocDTO[]): Promise<void> {
  if (getKvConfig()) {
    const ok = await kvSetJson(SJ_DOCS_KV_KEY, docs);
    if (!ok) throw new AppHttpError(503, 'Gagal menyimpan Surat Jalan ke Redis / KV.');
    memorySjDocs = docs;
    return;
  }
  memorySjDocs = docs;
  writeJsonToPaths('sj-docs.json', 'sgp-sj-docs.json', docs);
}

async function nextSjNumberNonPg(jenis: SuratJalanJenis, tanggalIso: string): Promise<string> {
  const ymd = tanggalIso.replace(/-/g, '').slice(0, 8) || todayServerWibISO().replace(/-/g, '');
  const seqKey = `SJ-${jenis}-${ymd}`;
  let seqMap: Record<string, number> = {};
  if (getKvConfig()) {
    const res = await kvGetJson<Record<string, number>>(SJ_SEQ_KV_KEY);
    seqMap = res.value && typeof res.value === 'object' ? { ...res.value } : {};
    const nextVal = Number(seqMap[seqKey] || 0) + 1;
    seqMap[seqKey] = nextVal;
    await kvSetJson(SJ_SEQ_KV_KEY, seqMap);
    memorySjSeqs = seqMap;
    return `SJ-${jenis}-${ymd}-${String(nextVal).padStart(4, '0')}`;
  }
  if (!memorySjSeqs) {
    const disk = readJsonFromPaths<Record<string, number>>('sj-seq.json', 'sgp-sj-seq.json');
    memorySjSeqs = disk && typeof disk === 'object' ? disk : {};
  }
  const nextVal = Number(memorySjSeqs[seqKey] || 0) + 1;
  memorySjSeqs[seqKey] = nextVal;
  writeJsonToPaths('sj-seq.json', 'sgp-sj-seq.json', memorySjSeqs);
  return `SJ-${jenis}-${ymd}-${String(nextVal).padStart(4, '0')}`;
}

function validateAndNormalizeLines(
  jenis: SuratJalanJenis,
  status: SuratJalanStatus,
  rawLines: SuratJalanLineInput[],
  rawWh: Record<string, unknown> | undefined
): { lines: SuratJalanItemDTO[]; totalItems: number; totalQty: number } {
  if (!Array.isArray(rawLines) || rawLines.length === 0) {
    throw new AppHttpError(400, 'Surat Jalan wajib memiliki minimal 1 baris item produk.');
  }
  const balances = computeWarehouseAvailableBalances(rawWh);
  const requestedPerLocSku = new Map<string, { sku: string; lok: string; qty: number; avail: number }>();

  const normalizedLines: SuratJalanItemDTO[] = rawLines.map((raw, idx) => {
    const qty = Number(raw.qty);
    if (!Number.isFinite(qty) || qty <= 0) {
      throw new AppHttpError(400, `Qty pada baris #${idx + 1} harus lebih besar dari 0.`);
    }
    const rawBc = normBarcode(raw.barcode);
    const rawSku = normSku(raw.sku);
    const mHit = (rawBc && balances.masterByBc.get(rawBc)) || (rawSku && balances.masterBySku.get(rawSku)) || null;
    const sku = rawSku || (mHit ? mHit.sku : '');
    const barcode = rawBc || (mHit ? mHit.barcode : '');
    const namaBarang = String(raw.namaBarang || (mHit && mHit.nama) || '').trim() || sku;
    const lokasi = normLoc(raw.lokasi);

    if (!sku) {
      throw new AppHttpError(400, `SKU / Barcode pada baris #${idx + 1} wajib diisi.`);
    }
    if (jenis === 'OUT' && status !== 'DRAFT' && !lokasi) {
      throw new AppHttpError(400, `Lokasi rak wajib dipilih untuk SKU ${sku} pada Surat Jalan Keluar.`);
    }

    const locSkuKey = lokasi ? stockKey(lokasi, sku, barcode) : '';
    const availAtLoc = lokasi
      ? Number(balances.byLocSku.get(locSkuKey) || 0)
      : Number(balances.bySku.get(sku) || 0);

    if (jenis === 'OUT') {
      const bucketKey = lokasi ? locSkuKey : `SKU:${sku}`;
      const prevBucket = requestedPerLocSku.get(bucketKey);
      const nextSum = (prevBucket ? prevBucket.qty : 0) + qty;
      requestedPerLocSku.set(bucketKey, {
        sku,
        lok: lokasi || '(semua lokasi)',
        qty: nextSum,
        avail: availAtLoc,
      });
    }

    return {
      id: makeStableId('sji'),
      suratJalanId: '',
      lineNo: idx + 1,
      barcode,
      sku,
      namaBarang,
      lokasi,
      qty,
      satuan: String(raw.satuan || 'PCS').trim().toUpperCase() || 'PCS',
      expDate: String(raw.expDate || '').trim(),
      keterangan: String(raw.keterangan || '').trim(),
      availableQtySnapshot: availAtLoc,
    };
  });

  if (jenis === 'OUT') {
    for (const check of requestedPerLocSku.values()) {
      if (check.qty > check.avail) {
        throw new AppHttpError(
          409,
          `Stok tidak mencukupi untuk SKU ${check.sku} di ${check.lok}: tersedia ${check.avail}, diminta ${check.qty}.`,
          'INSUFFICIENT_STOCK'
        );
      }
    }
  }

  const totalItems = normalizedLines.length;
  const totalQty = normalizedLines.reduce((s, it) => s + it.qty, 0);
  return { lines: normalizedLines, totalItems, totalQty };
}

export async function listSuratJalan(params: {
  actor: SuratJalanActor;
  warehouseId?: string;
  status?: string;
  jenis?: string;
  from?: string;
  to?: string;
  stockkeeper?: string;
  q?: string;
  page?: number;
  limit?: number;
}): Promise<{
  totalItems: number;
  totalPages: number;
  page: number;
  limit: number;
  summary: { total: number; draft: number; ready: number; inTransit: number; completed: number; cancelled: number };
  items: SuratJalanDocDTO[];
}> {
  let docs: SuratJalanDocDTO[] = [];

  if (hasPostgresConfig()) {
    await ensureRelationalSchema();
    const pool = getPool();
    if (!pool) throw new AppHttpError(503, 'Koneksi PostgreSQL tidak tersedia.');
    const res = await pool.query<Record<string, unknown>>(
      `SELECT * FROM surat_jalan ORDER BY created_at DESC LIMIT 1000`
    );
    docs = res.rows.map(mapPgHeaderRow);
  } else {
    docs = await readSjDocsKvOrFile();
  }

  // Filter visibility strictly for Stockkeeper
  let scoped = docs.filter((d) => isStockkeeperAssignedToDoc(d, params.actor));
  if (params.warehouseId && params.warehouseId !== 'all') {
    scoped = scoped.filter((d) => d.warehouseId === params.warehouseId);
  }

  const summary = {
    total: scoped.length,
    draft: scoped.filter((d) => d.status === 'DRAFT').length,
    ready: scoped.filter((d) => d.status === 'READY').length,
    inTransit: scoped.filter((d) => d.status === 'IN_TRANSIT').length,
    completed: scoped.filter((d) => d.status === 'COMPLETED').length,
    cancelled: scoped.filter((d) => d.status === 'CANCELLED').length,
  };

  const qLower = (params.q || '').trim().toLowerCase();
  const skLower = (params.stockkeeper || '').trim().toLowerCase();
  const filtered = scoped.filter((d) => {
    if (params.status && params.status !== 'ALL' && d.status !== params.status) return false;
    if (params.jenis && params.jenis !== 'ALL' && d.jenis !== params.jenis) return false;
    if (params.from && d.tanggalSj < params.from) return false;
    if (params.to && d.tanggalSj > params.to) return false;
    if (skLower && skLower !== 'all') {
      const target = `${d.assignedName} ${d.createdByName} ${d.processedByName}`.toLowerCase();
      if (!target.includes(skLower)) return false;
    }
    if (qLower) {
      const hay = [
        d.sjNumber,
        d.nomorPo,
        d.noSjSupplier,
        d.supplierOrTujuan,
        d.assignedName,
        d.driverName,
        d.vehiclePlate,
        d.createdByName,
        d.notes,
      ]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(qLower)) return false;
    }
    return true;
  });

  const safeLimit = Math.max(10, Math.min(200, params.limit || 25));
  const totalItems = filtered.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / safeLimit));
  const safePage = Math.min(Math.max(1, params.page || 1), totalPages);
  const offset = (safePage - 1) * safeLimit;

  return {
    totalItems,
    totalPages,
    page: safePage,
    limit: safeLimit,
    summary,
    items: filtered.slice(offset, offset + safeLimit),
  };
}

export async function getSuratJalanDetail(
  id: string,
  actor: SuratJalanActor
): Promise<SuratJalanDocDTO> {
  if (hasPostgresConfig()) {
    await ensureRelationalSchema();
    const pool = getPool();
    if (!pool) throw new AppHttpError(503, 'Koneksi PostgreSQL tidak tersedia.');
    const hdrRes = await pool.query<Record<string, unknown>>(
      `SELECT * FROM surat_jalan WHERE id = $1 LIMIT 1`,
      [id]
    );
    if (!hdrRes.rows.length) {
      throw new AppHttpError(404, 'Dokumen Surat Jalan tidak ditemukan.');
    }
    const header = mapPgHeaderRow(hdrRes.rows[0]);
    if (!isStockkeeperAssignedToDoc(header, actor)) {
      throw new AppHttpError(403, 'Anda tidak memiliki akses ke dokumen Surat Jalan ini.');
    }
    const [itemsRes, histRes, txRes] = await Promise.all([
      pool.query<Record<string, unknown>>(
        `SELECT * FROM surat_jalan_items WHERE surat_jalan_id = $1 ORDER BY line_no ASC`,
        [id]
      ),
      pool.query<Record<string, unknown>>(
        `SELECT * FROM surat_jalan_status_history WHERE surat_jalan_id = $1 ORDER BY created_at ASC`,
        [id]
      ),
      pool.query<Record<string, unknown>>(
        `SELECT id, sku, nama_barang, lokasi, qty, direction, status, created_by_name, tx_at
         FROM stock_transactions WHERE reference_type = 'SURAT_JALAN' AND reference_id = $1
         ORDER BY created_at ASC`,
        [id]
      ),
    ]);
    return {
      ...header,
      items: itemsRes.rows.map(mapPgItemRow),
      statusHistory: histRes.rows.map(mapPgHistoryRow),
      linkedTransactions: txRes.rows,
    };
  }

  const docs = await readSjDocsKvOrFile();
  const doc = docs.find((d) => d.id === id);
  if (!doc) throw new AppHttpError(404, 'Dokumen Surat Jalan tidak ditemukan.');
  if (!isStockkeeperAssignedToDoc(doc, actor)) {
    throw new AppHttpError(403, 'Anda tidak memiliki akses ke dokumen Surat Jalan ini.');
  }
  return doc;
}

export async function createSuratJalan(
  input: CreateSuratJalanInput,
  actor: SuratJalanActor,
  readWarehouseStateFn: () => Promise<SharedWarehouseStateLike>
): Promise<SuratJalanDocDTO> {
  const tanggalSj =
    input.tanggalSj && /^\d{4}-\d{2}-\d{2}$/.test(input.tanggalSj)
      ? input.tanggalSj
      : todayServerWibISO();
  const status: SuratJalanStatus = input.initialStatus === 'READY' ? 'READY' : 'DRAFT';
  const wid = input.warehouseId || 'gp1';
  const actorDisplay = actor.stockkeeperName || actor.fullName || actor.email;
  const assignedUserId =
    actor.role === 'stockkeeper' ? actor.userId : String(input.assignedUserId || '').trim();
  const assignedName =
    actor.role === 'stockkeeper'
      ? actorDisplay
      : String(input.assignedName || '').trim();

  const state = await readWarehouseStateFn();
  const rawWh = state.warehouses?.[wid];
  const { lines, totalItems, totalQty } = validateAndNormalizeLines(
    input.jenis,
    status,
    input.items,
    rawWh
  );

  if (hasPostgresConfig()) {
    await ensureRelationalSchema();
    const txOut = await withPgTransaction(async (client) => {
      const ymd = tanggalSj.replace(/-/g, '').slice(0, 8);
      const seqKey = `SJ-${input.jenis}-${ymd}`;
      const seqRes = await client.query<{ last_seq: number }>(
        `INSERT INTO surat_jalan_sequences (seq_key, last_seq, updated_at)
         VALUES ($1, 1, NOW())
         ON CONFLICT (seq_key) DO UPDATE SET last_seq = surat_jalan_sequences.last_seq + 1, updated_at = NOW()
         RETURNING last_seq`,
        [seqKey]
      );
      const seqNum = Number(seqRes.rows[0].last_seq);
      const sjNumber = `SJ-${input.jenis}-${ymd}-${String(seqNum).padStart(4, '0')}`;
      const sjId = makeStableId('sj');

      const hdrRes = await client.query<Record<string, unknown>>(
        `INSERT INTO surat_jalan (
           id, warehouse_id, sj_number, jenis, tanggal_sj, nomor_po, no_sj_supplier,
           supplier_or_tujuan, assigned_user_id, assigned_name, driver_name, vehicle_plate,
           notes, status, total_items, total_qty,
           created_by_user_id, created_by_name, created_by_email,
           updated_by_user_id, updated_by_name, created_at, updated_at
         ) VALUES (
           $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$17,$18,NOW(),NOW()
         ) RETURNING *`,
        [
          sjId,
          wid,
          sjNumber,
          input.jenis,
          tanggalSj,
          String(input.nomorPo || '').trim(),
          String(input.noSjSupplier || '').trim(),
          String(input.supplierOrTujuan || '').trim(),
          assignedUserId || null,
          assignedName,
          String(input.driverName || '').trim(),
          String(input.vehiclePlate || '').trim().toUpperCase(),
          String(input.notes || '').trim(),
          status,
          totalItems,
          totalQty,
          actor.userId,
          actorDisplay,
          actor.email,
        ]
      );

      const savedItems: SuratJalanItemDTO[] = [];
      for (const ln of lines) {
        const itemId = makeStableId('sji');
        const ir = await client.query<Record<string, unknown>>(
          `INSERT INTO surat_jalan_items (
             id, surat_jalan_id, line_no, barcode, sku, nama_barang, lokasi,
             qty, satuan, exp_date, keterangan, available_qty_snapshot, created_at, updated_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,NOW(),NOW())
           RETURNING *`,
          [
            itemId,
            sjId,
            ln.lineNo,
            ln.barcode,
            ln.sku,
            ln.namaBarang,
            ln.lokasi,
            ln.qty,
            ln.satuan,
            ln.expDate,
            ln.keterangan,
            ln.availableQtySnapshot,
          ]
        );
        savedItems.push(mapPgItemRow(ir.rows[0]));
      }

      const histRes = await client.query<Record<string, unknown>>(
        `INSERT INTO surat_jalan_status_history (
           id, surat_jalan_id, from_status, to_status, note,
           actor_user_id, actor_name, actor_email, actor_role, created_at
         ) VALUES ($1,$2,NULL,$3,$4,$5,$6,$7,$8,NOW())
         RETURNING *`,
        [
          makeStableId('sjh'),
          sjId,
          status,
          `Dokumen dibuat (${status}) dengan ${totalItems} item (${totalQty} total qty).`,
          actor.userId,
          actorDisplay,
          actor.email,
          actor.role,
        ]
      );

      return {
        ...mapPgHeaderRow(hdrRes.rows[0]),
        items: savedItems,
        statusHistory: [mapPgHistoryRow(histRes.rows[0])],
        linkedTransactions: [],
      };
    });
    if (txOut.error) throw txOut.error;
    if (txOut.result) return txOut.result;
  }

  return runWarehouseMutationSerialized(async () => {
    const docs = await readSjDocsKvOrFile();
    const sjNumber = await nextSjNumberNonPg(input.jenis, tanggalSj);
    const sjId = makeStableId('sj');
    const nowIso = new Date().toISOString();
    const nowWib = formatServerWibDateTime(Date.parse(nowIso));
    const itemsWithParent = lines.map((ln) => ({ ...ln, suratJalanId: sjId }));
    const createdDoc: SuratJalanDocDTO = {
      id: sjId,
      warehouseId: wid,
      sjNumber,
      jenis: input.jenis,
      tanggalSj,
      nomorPo: String(input.nomorPo || '').trim(),
      noSjSupplier: String(input.noSjSupplier || '').trim(),
      supplierOrTujuan: String(input.supplierOrTujuan || '').trim(),
      assignedUserId,
      assignedName,
      driverName: String(input.driverName || '').trim(),
      vehiclePlate: String(input.vehiclePlate || '').trim().toUpperCase(),
      notes: String(input.notes || '').trim(),
      status,
      cancelReason: '',
      totalItems,
      totalQty,
      stockPostedAt: null,
      stockPostRevision: null,
      createdByUserId: actor.userId,
      createdByName: actorDisplay,
      createdByEmail: actor.email,
      updatedByUserId: actor.userId,
      updatedByName: actorDisplay,
      processedByUserId: '',
      processedByName: '',
      completedAt: null,
      cancelledAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
      createdAtWib: nowWib,
      updatedAtWib: nowWib,
      items: itemsWithParent,
      statusHistory: [
        {
          id: makeStableId('sjh'),
          suratJalanId: sjId,
          fromStatus: null,
          toStatus: status,
          note: `Dokumen dibuat (${status}) dengan ${totalItems} item (${totalQty} total qty).`,
          actorUserId: actor.userId,
          actorName: actorDisplay,
          actorEmail: actor.email,
          actorRole: actor.role,
          createdAt: nowIso,
          createdAtWib: nowWib,
        },
      ],
      linkedTransactions: [],
    };
    await writeSjDocsKvOrFile([createdDoc, ...docs]);
    return createdDoc;
  });
}

export async function updateSuratJalanDraft(
  id: string,
  patch: Partial<Omit<CreateSuratJalanInput, 'warehouseId' | 'jenis' | 'initialStatus'>>,
  actor: SuratJalanActor,
  readWarehouseStateFn: () => Promise<SharedWarehouseStateLike>
): Promise<SuratJalanDocDTO> {
  if (actor.role === 'stockkeeper') {
    throw new AppHttpError(403, 'Hanya Admin atau Super Admin yang dapat mengedit dokumen Surat Jalan.');
  }
  const existing = await getSuratJalanDetail(id, actor);
  if (existing.status === 'COMPLETED' || existing.status === 'CANCELLED') {
    throw new AppHttpError(409, `Dokumen berstatus ${existing.status} tidak dapat diubah.`);
  }
  if (existing.status !== 'DRAFT' && patch.items !== undefined) {
    throw new AppHttpError(
      409,
      'Item barang hanya dapat diedit saat status DRAFT. Untuk perubahan item, buat revisi atau batalkan dokumen.'
    );
  }

  const state = await readWarehouseStateFn();
  const rawWh = state.warehouses?.[existing.warehouseId];
  const nextLinesPayload = patch.items !== undefined
    ? validateAndNormalizeLines(existing.jenis, existing.status, patch.items, rawWh)
    : null;

  const actorDisplay = actor.stockkeeperName || actor.fullName || actor.email;
  const nextTanggal =
    patch.tanggalSj && /^\d{4}-\d{2}-\d{2}$/.test(patch.tanggalSj)
      ? patch.tanggalSj
      : existing.tanggalSj;
  const nextNomorPo = patch.nomorPo !== undefined ? patch.nomorPo.trim() : existing.nomorPo;
  const nextNoSjSup = patch.noSjSupplier !== undefined ? patch.noSjSupplier.trim() : existing.noSjSupplier;
  const nextTujuan = patch.supplierOrTujuan !== undefined ? patch.supplierOrTujuan.trim() : existing.supplierOrTujuan;
  const nextAssignedUid = patch.assignedUserId !== undefined ? patch.assignedUserId.trim() : existing.assignedUserId;
  const nextAssignedName = patch.assignedName !== undefined ? patch.assignedName.trim() : existing.assignedName;
  const nextDriver = patch.driverName !== undefined ? patch.driverName.trim() : existing.driverName;
  const nextPlate = patch.vehiclePlate !== undefined ? patch.vehiclePlate.trim().toUpperCase() : existing.vehiclePlate;
  const nextNotes = patch.notes !== undefined ? patch.notes.trim() : existing.notes;

  if (hasPostgresConfig()) {
    await ensureRelationalSchema();
    const txOut = await withPgTransaction(async (client) => {
      await client.query(`SELECT id FROM surat_jalan WHERE id = $1 FOR UPDATE`, [id]);
      await client.query(
        `UPDATE surat_jalan
         SET tanggal_sj = $2, nomor_po = $3, no_sj_supplier = $4, supplier_or_tujuan = $5,
             assigned_user_id = $6, assigned_name = $7, driver_name = $8, vehicle_plate = $9,
             notes = $10, total_items = $11, total_qty = $12,
             updated_by_user_id = $13, updated_by_name = $14, updated_at = NOW()
         WHERE id = $1`,
        [
          id,
          nextTanggal,
          nextNomorPo,
          nextNoSjSup,
          nextTujuan,
          nextAssignedUid || null,
          nextAssignedName,
          nextDriver,
          nextPlate,
          nextNotes,
          nextLinesPayload ? nextLinesPayload.totalItems : existing.totalItems,
          nextLinesPayload ? nextLinesPayload.totalQty : existing.totalQty,
          actor.userId,
          actorDisplay,
        ]
      );
      if (nextLinesPayload) {
        await client.query(`DELETE FROM surat_jalan_items WHERE surat_jalan_id = $1`, [id]);
        for (const ln of nextLinesPayload.lines) {
          await client.query(
            `INSERT INTO surat_jalan_items (
               id, surat_jalan_id, line_no, barcode, sku, nama_barang, lokasi,
               qty, satuan, exp_date, keterangan, available_qty_snapshot, created_at, updated_at
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,NOW(),NOW())`,
            [
              makeStableId('sji'),
              id,
              ln.lineNo,
              ln.barcode,
              ln.sku,
              ln.namaBarang,
              ln.lokasi,
              ln.qty,
              ln.satuan,
              ln.expDate,
              ln.keterangan,
              ln.availableQtySnapshot,
            ]
          );
        }
      }
      await client.query(
        `INSERT INTO surat_jalan_status_history (
           id, surat_jalan_id, from_status, to_status, note,
           actor_user_id, actor_name, actor_email, actor_role, created_at
         ) VALUES ($1,$2,$3,$3,'Pembaruan data dokumen',$4,$5,$6,$7,NOW())`,
        [makeStableId('sjh'), id, existing.status, actor.userId, actorDisplay, actor.email, actor.role]
      );
    });
    if (txOut.error) throw txOut.error;
    return getSuratJalanDetail(id, actor);
  }

  return runWarehouseMutationSerialized(async () => {
    const docs = await readSjDocsKvOrFile();
    const idx = docs.findIndex((d) => d.id === id);
    if (idx < 0) throw new AppHttpError(404, 'Dokumen Surat Jalan tidak ditemukan.');
    const cur = docs[idx];
    const nowIso = new Date().toISOString();
    const nowWib = formatServerWibDateTime(Date.parse(nowIso));
    const updated: SuratJalanDocDTO = {
      ...cur,
      tanggalSj: nextTanggal,
      nomorPo: nextNomorPo,
      noSjSupplier: nextNoSjSup,
      supplierOrTujuan: nextTujuan,
      assignedUserId: nextAssignedUid,
      assignedName: nextAssignedName,
      driverName: nextDriver,
      vehiclePlate: nextPlate,
      notes: nextNotes,
      totalItems: nextLinesPayload ? nextLinesPayload.totalItems : cur.totalItems,
      totalQty: nextLinesPayload ? nextLinesPayload.totalQty : cur.totalQty,
      items: nextLinesPayload
        ? nextLinesPayload.lines.map((ln) => ({ ...ln, suratJalanId: id }))
        : cur.items,
      updatedByUserId: actor.userId,
      updatedByName: actorDisplay,
      updatedAt: nowIso,
      updatedAtWib: nowWib,
      statusHistory: [
        ...(cur.statusHistory || []),
        {
          id: makeStableId('sjh'),
          suratJalanId: id,
          fromStatus: cur.status,
          toStatus: cur.status,
          note: 'Pembaruan data dokumen',
          actorUserId: actor.userId,
          actorName: actorDisplay,
          actorEmail: actor.email,
          actorRole: actor.role,
          createdAt: nowIso,
          createdAtWib: nowWib,
        },
      ],
    };
    const nextDocs = docs.slice();
    nextDocs[idx] = updated;
    await writeSjDocsKvOrFile(nextDocs);
    return updated;
  });
}

function applyCompletionToWarehouseState(params: {
  currentState: SharedWarehouseStateLike;
  doc: SuratJalanDocDTO;
  items: SuratJalanItemDTO[];
  actor: SuratJalanActor;
  nowMs: number;
}): {
  nextState: SharedWarehouseStateLike;
  deltaEntry: DeltaLogEntry;
  postedTransactions: Array<Record<string, unknown>>;
  auditEntry: Record<string, unknown>;
} {
  const { currentState, doc, items, actor, nowMs } = params;
  const wid = doc.warehouseId || 'gp1';
  const prevWarehouses = currentState.warehouses || {};
  const prevWh: Record<string, unknown> = prevWarehouses[wid]
    ? { ...prevWarehouses[wid] }
    : {
        master: [],
        lokasi: [],
        suppliers: [],
        opening: [],
        allstock: [],
        masuk: [],
        keluar: [],
        pindah: [],
        defect: [],
        batches: [],
        cycleCounts: [],
        inboundRegister: [],
        auditLogs: [],
        lokasiMeta: {},
        supplierMeta: {},
        cutoff: doc.tanggalSj,
        min: 10,
        mode: 'mut',
        cover: 7,
        expMonths: 7,
      };

  // Validate OUT stock balance under transaction lock
  if (doc.jenis === 'OUT') {
    const balances = computeWarehouseAvailableBalances(prevWh);
    const neededMap = new Map<string, { sku: string; lok: string; needed: number; avail: number }>();
    for (const it of items) {
      const lok = normLoc(it.lokasi);
      const sku = normSku(it.sku);
      const bc = normBarcode(it.barcode);
      if (!lok) {
        throw new AppHttpError(
          400,
          `Lokasi rak untuk SKU ${sku} wajib diisi sebelum menyelesaikan Surat Jalan Keluar.`
        );
      }
      const key = stockKey(lok, sku, bc);
      const avail = Number(balances.byLocSku.get(key) || 0);
      const prevNeed = neededMap.get(key);
      neededMap.set(key, {
        sku,
        lok,
        needed: (prevNeed ? prevNeed.needed : 0) + Number(it.qty || 0),
        avail,
      });
    }
    for (const check of neededMap.values()) {
      if (check.needed > check.avail) {
        throw new AppHttpError(
          409,
          `Stok tidak mencukupi saat penyelesaian Surat Jalan untuk SKU ${check.sku} di ${check.lok}: tersedia ${check.avail}, diminta ${check.needed}.`,
          'INSUFFICIENT_STOCK'
        );
      }
    }
  }

  const wibNow = formatServerWibDateTime(nowMs);
  const actorDisplay = actor.stockkeeperName || actor.fullName || actor.email;
  const nextWh = { ...prevWh };
  const targetCollectionKey = doc.jenis === 'IN' ? 'masuk' : 'keluar';
  const existingArr = Array.isArray(nextWh[targetCollectionKey])
    ? (nextWh[targetCollectionKey] as Array<Record<string, unknown>>).slice()
    : [];
  const existingBatches = Array.isArray(nextWh.batches)
    ? (nextWh.batches as Array<Record<string, unknown>>).slice()
    : [];
  const existingAudit = Array.isArray(nextWh.auditLogs)
    ? (nextWh.auditLogs as Array<Record<string, unknown>>).slice()
    : [];

  const postedTransactions: Array<Record<string, unknown>> = [];

  for (const it of items) {
    const txId = `sjtx_${doc.id}_${it.lineNo}_${nowMs.toString(36)}`;
    const lok = normLoc(it.lokasi) || 'GUDANG';
    const rowRecord: Record<string, unknown> = {
      id: txId,
      tgl: doc.tanggalSj,
      barcode: it.barcode,
      sku: it.sku,
      nama: it.namaBarang,
      lok,
      qty: it.qty,
      ket: `SJ ${doc.sjNumber} · ${doc.supplierOrTujuan}${it.keterangan ? ' · ' + it.keterangan : ''}`,
      by: actorDisplay,
      supplier: doc.jenis === 'IN' ? doc.supplierOrTujuan : '',
      tujuan: doc.jenis === 'OUT' ? doc.supplierOrTujuan : '',
      po_delivery_number: doc.nomorPo,
      noDoc: doc.sjNumber,
      driver: doc.driverName,
      noPlat: doc.vehiclePlate,
      surat_jalan_id: doc.id,
      surat_jalan_no: doc.sjNumber,
      satuan: it.satuan,
      exp: it.expDate || '',
      n: 1,
      tx_at: wibNow,
      created_at: wibNow,
      created_by: actorDisplay,
      created_by_user_id: actor.userId,
      created_by_name: actorDisplay,
      created_by_email: actor.email,
      created_by_role: actor.role,
      updated_at: wibNow,
      updated_by: actorDisplay,
      updated_by_user_id: actor.userId,
      updated_by_name: actorDisplay,
      updated_by_email: actor.email,
    };
    existingArr.push(rowRecord);

    if (doc.jenis === 'IN' && it.expDate) {
      existingBatches.push({
        id: `sjb_${doc.id}_${it.lineNo}_${nowMs.toString(36)}`,
        barcode: it.barcode,
        sku: it.sku,
        nama: it.namaBarang,
        lok,
        exp: it.expDate,
        qty: it.qty,
        status: 'AKTIF',
        surat_jalan_id: doc.id,
        surat_jalan_no: doc.sjNumber,
        tx_at: wibNow,
        created_at: wibNow,
        created_by: actorDisplay,
        created_by_user_id: actor.userId,
        created_by_name: actorDisplay,
        created_by_email: actor.email,
        updated_at: wibNow,
        updated_by: actorDisplay,
      });
    }

    postedTransactions.push({
      id: `stx_${doc.id}_${it.lineNo}`,
      warehouseId: wid,
      txType: doc.jenis === 'IN' ? 'SURAT_JALAN_IN' : 'SURAT_JALAN_OUT',
      referenceType: 'SURAT_JALAN',
      referenceId: doc.id,
      referenceNo: doc.sjNumber,
      barcode: it.barcode,
      sku: it.sku,
      namaBarang: it.namaBarang,
      lokasi: lok,
      qty: doc.jenis === 'IN' ? it.qty : -Math.abs(it.qty),
      direction: doc.jenis === 'IN' ? 'IN' : 'OUT',
      status: 'COMPLETED',
      notes: `Otomatis dari ${doc.sjNumber}`,
      createdByUserId: actor.userId,
      createdByName: actorDisplay,
      createdByEmail: actor.email,
      createdByRole: actor.role,
      txAtIso: new Date(nowMs).toISOString(),
      txAtWib: wibNow,
    });
  }

  const auditEntry: Record<string, unknown> = {
    id: `aud_sj_${doc.id}_${nowMs.toString(36)}`,
    warehouseId: wid,
    module: 'Surat Jalan',
    action: doc.jenis === 'IN' ? 'COMPLETE_SJ_IN' : 'COMPLETE_SJ_OUT',
    entityId: doc.sjNumber,
    entityLabel: `${doc.sjNumber} (${doc.totalItems} item · ${doc.totalQty} qty)`,
    summary: `Menyelesaikan Surat Jalan ${doc.jenis} ${doc.sjNumber} (${doc.supplierOrTujuan}) dan memperbarui stok otomatis.`,
    actor: actorDisplay,
    actor_user_id: actor.userId,
    actor_name: actorDisplay,
    actor_email: actor.email,
    role: actor.role,
    timestamp_wib: wibNow,
    timestamp_ms: nowMs,
    source: 'surat_jalan',
    before: { status: doc.status },
    after: {
      status: 'COMPLETED',
      sjNumber: doc.sjNumber,
      jenis: doc.jenis,
      totalItems: doc.totalItems,
      totalQty: doc.totalQty,
      items: items.map((i) => ({ sku: i.sku, lok: i.lokasi, qty: i.qty })),
    },
  };

  existingAudit.unshift(auditEntry);
  nextWh[targetCollectionKey] = existingArr;
  nextWh.batches = existingBatches;
  nextWh.auditLogs = existingAudit.slice(0, MAX_AUDIT_LOGS);

  const nextMeta = currentState.warehousesMeta.some((m) => m.id === wid)
    ? currentState.warehousesMeta
    : [...currentState.warehousesMeta, { id: wid, nama: wid.toUpperCase(), legacy: wid === 'gp1' }];

  const nextWarehouses = {
    ...prevWarehouses,
    [wid]: nextWh,
  };

  const nextRevision = Number(currentState.revision || 0) + 1;
  const nextState: SharedWarehouseStateLike = {
    revision: nextRevision,
    updatedAt: nowMs,
    updatedBy: actor.email,
    warehousesMeta: nextMeta,
    warehouses: nextWarehouses,
  };

  const delta = computeSnapshotDelta(
    currentState.warehousesMeta,
    prevWarehouses,
    nextMeta,
    nextWarehouses,
    { preserveAuditLogs: false }
  );

  const deltaEntry: DeltaLogEntry = {
    revision: nextRevision,
    updatedAt: nowMs,
    updatedBy: actor.email,
    delta: delta || { warehouses: { [wid]: {} } },
  };

  return { nextState, deltaEntry, postedTransactions, auditEntry };
}

export async function transitionSuratJalanStatus(params: {
  id: string;
  targetStatus: SuratJalanStatus;
  note?: string;
  cancelReason?: string;
  actor: SuratJalanActor;
  readWarehouseStateFn: () => Promise<SharedWarehouseStateLike>;
  writeWarehouseStateFn: (next: SharedWarehouseStateLike, delta: DeltaLogEntry) => Promise<void>;
  syncMemoryWarehouseStateFn: (next: SharedWarehouseStateLike) => void;
  nowMs?: number;
}): Promise<SuratJalanDocDTO> {
  const { id, targetStatus, actor } = params;
  const nowMs = params.nowMs || Date.now();
  const actorDisplay = actor.stockkeeperName || actor.fullName || actor.email;
  const cleanNote = String(params.note || '').trim();
  const cleanCancel = String(params.cancelReason || '').trim();

  if (targetStatus === 'CANCELLED') {
    if (actor.role === 'stockkeeper') {
      throw new AppHttpError(403, 'Hanya Admin atau Super Admin yang dapat membatalkan Surat Jalan.');
    }
    if (!cleanCancel) {
      throw new AppHttpError(400, 'Alasan pembatalan wajib diisi sebelum membatalkan Surat Jalan.');
    }
  }

  const validateTransitionAllowed = (currentStatus: SuratJalanStatus) => {
    if (currentStatus === 'COMPLETED') {
      throw new AppHttpError(409, 'Surat Jalan sudah selesai (COMPLETED) dan stok sudah diposting.');
    }
    if (currentStatus === 'CANCELLED') {
      throw new AppHttpError(409, 'Surat Jalan sudah dibatalkan (CANCELLED).');
    }
    if (targetStatus === currentStatus) {
      throw new AppHttpError(409, `Surat Jalan sudah berada pada status ${currentStatus}.`);
    }
    if (targetStatus === 'DRAFT') {
      throw new AppHttpError(400, 'Tidak dapat mengembalikan status ke DRAFT.');
    }
    if (currentStatus === 'DRAFT' && targetStatus !== 'READY' && targetStatus !== 'CANCELLED') {
      throw new AppHttpError(400, 'Surat Jalan berstatus DRAFT harus dijadikan READY terlebih dahulu.');
    }
  };

  if (hasPostgresConfig()) {
    await ensureRelationalSchema();
    const txRes = await withPgTransaction(async (client) => {
      const hdrRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM surat_jalan WHERE id = $1 FOR UPDATE`,
        [id]
      );
      if (!hdrRes.rows.length) {
        throw new AppHttpError(404, 'Dokumen Surat Jalan tidak ditemukan.');
      }
      const doc = mapPgHeaderRow(hdrRes.rows[0]);
      if (!isStockkeeperAssignedToDoc(doc, actor)) {
        throw new AppHttpError(403, 'Anda tidak memiliki akses ke dokumen Surat Jalan ini.');
      }
      if (targetStatus === 'COMPLETED' && doc.stockPostedAt) {
        throw new AppHttpError(409, 'Stok Surat Jalan ini sudah diposting sebelumnya (idempoten).');
      }
      validateTransitionAllowed(doc.status);

      const itemsRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM surat_jalan_items WHERE surat_jalan_id = $1 ORDER BY line_no ASC`,
        [id]
      );
      const items = itemsRes.rows.map(mapPgItemRow);

      let completedNextState: SharedWarehouseStateLike | null = null;
      if (targetStatus === 'COMPLETED') {
        const stateRow = await client.query<{ value: unknown }>(
          `SELECT value FROM sgp_store WHERE key = 'sgp:warehouse:state' FOR UPDATE`
        );
        const rawState = stateRow.rows.length
          ? typeof stateRow.rows[0].value === 'string'
            ? JSON.parse(stateRow.rows[0].value)
            : stateRow.rows[0].value
          : null;
        const currentState: SharedWarehouseStateLike = rawState && typeof rawState === 'object'
          ? (rawState as SharedWarehouseStateLike)
          : { revision: 0, updatedAt: 0, updatedBy: '', warehousesMeta: [], warehouses: {} };

        const { nextState, deltaEntry, postedTransactions, auditEntry } = applyCompletionToWarehouseState({
          currentState,
          doc,
          items,
          actor,
          nowMs,
        });
        completedNextState = nextState;

        await client.query(
          `INSERT INTO sgp_store (key, value, updated_at)
           VALUES ('sgp:warehouse:state', $1::jsonb, NOW())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
          [JSON.stringify(nextState)]
        );

        const deltasRow = await client.query<{ value: unknown }>(
          `SELECT value FROM sgp_store WHERE key = 'sgp:warehouse:deltas' FOR UPDATE`
        );
        const prevDeltasRaw = deltasRow.rows.length
          ? typeof deltasRow.rows[0].value === 'string'
            ? JSON.parse(deltasRow.rows[0].value)
            : deltasRow.rows[0].value
          : [];
        const prevDeltas = Array.isArray(prevDeltasRaw) ? (prevDeltasRaw as DeltaLogEntry[]) : [];
        const minRev = Math.max(1, deltaEntry.revision - MAX_DELTA_ENTRIES + 1);
        const nextDeltas = prevDeltas
          .filter((d) => d && typeof d.revision === 'number' && d.revision >= minRev && d.revision < deltaEntry.revision)
          .concat([deltaEntry])
          .slice(-MAX_DELTA_ENTRIES);

        await client.query(
          `INSERT INTO sgp_store (key, value, updated_at)
           VALUES ('sgp:warehouse:deltas', $1::jsonb, NOW())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
          [JSON.stringify(nextDeltas)]
        );

        for (const stx of postedTransactions) {
          await client.query(
            `INSERT INTO stock_transactions (
               id, warehouse_id, tx_type, reference_type, reference_id, reference_no,
               barcode, sku, nama_barang, lokasi, qty, direction, status, notes,
               created_by_user_id, created_by_name, created_by_email, created_by_role,
               tx_at, created_at
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,NOW())`,
            [
              stx.id,
              stx.warehouseId,
              stx.txType,
              stx.referenceType,
              stx.referenceId,
              stx.referenceNo,
              stx.barcode,
              stx.sku,
              stx.namaBarang,
              stx.lokasi,
              Math.abs(Number(stx.qty || 0)),
              stx.direction,
              'COMPLETED',
              stx.notes,
              actor.userId,
              actorDisplay,
              actor.email,
              actor.role,
              new Date(nowMs),
            ]
          );
        }

        await client.query(
          `INSERT INTO audit_logs (
             id, warehouse_id, user_id, actor_email, actor_name, actor_role,
             module, action, entity_id, entity_label, summary,
             status_label, before_json, after_json, source, timestamp_wib, created_at
           ) VALUES ($1,$2,$3,$4,$5,$6,'Surat Jalan',$7,$8,$9,$10,'COMPLETED',$11::jsonb,$12::jsonb,'surat_jalan',$13,NOW())
           ON CONFLICT (id) DO NOTHING`,
          [
            String(auditEntry.id),
            doc.warehouseId,
            actor.userId || null,
            actor.email,
            actorDisplay,
            actor.role,
            String(auditEntry.action),
            doc.sjNumber,
            String(auditEntry.entityLabel),
            String(auditEntry.summary),
            JSON.stringify(auditEntry.before),
            JSON.stringify(auditEntry.after),
            String(auditEntry.timestamp_wib),
          ]
        );

        await client.query(
          `UPDATE surat_jalan
           SET status = 'COMPLETED',
               stock_posted_at = NOW(),
               stock_post_revision = $2,
               completed_at = NOW(),
               processed_by_user_id = $3,
               processed_by_name = $4,
               updated_by_user_id = $3,
               updated_by_name = $4,
               updated_at = NOW()
           WHERE id = $1`,
          [id, nextState.revision, actor.userId, actorDisplay]
        );
      } else if (targetStatus === 'CANCELLED') {
        await client.query(
          `UPDATE surat_jalan
           SET status = 'CANCELLED',
               cancel_reason = $2,
               cancelled_at = NOW(),
               processed_by_user_id = $3,
               processed_by_name = $4,
               updated_by_user_id = $3,
               updated_by_name = $4,
               updated_at = NOW()
           WHERE id = $1`,
          [id, cleanCancel, actor.userId, actorDisplay]
        );
      } else {
        await client.query(
          `UPDATE surat_jalan
           SET status = $2,
               processed_by_user_id = $3,
               processed_by_name = $4,
               updated_by_user_id = $3,
               updated_by_name = $4,
               updated_at = NOW()
           WHERE id = $1`,
          [id, targetStatus, actor.userId, actorDisplay]
        );
      }

      const historyNote =
        targetStatus === 'CANCELLED'
          ? `Dibatalkan: ${cleanCancel}`
          : cleanNote || `Status diubah dari ${doc.status} menjadi ${targetStatus}`;

      await client.query(
        `INSERT INTO surat_jalan_status_history (
           id, surat_jalan_id, from_status, to_status, note,
           actor_user_id, actor_name, actor_email, actor_role, created_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW())`,
        [
          makeStableId('sjh'),
          id,
          doc.status,
          targetStatus,
          historyNote,
          actor.userId,
          actorDisplay,
          actor.email,
          actor.role,
        ]
      );

      return completedNextState;
    });

    if (txRes.error) throw txRes.error;
    if (txRes.result) {
      params.syncMemoryWarehouseStateFn(txRes.result);
      invalidateServerStockIndexCache();
    }
    return getSuratJalanDetail(id, actor);
  }

  return runWarehouseMutationSerialized(async () => {
    const docs = await readSjDocsKvOrFile();
    const idx = docs.findIndex((d) => d.id === id);
    if (idx < 0) throw new AppHttpError(404, 'Dokumen Surat Jalan tidak ditemukan.');
    const doc = docs[idx];
    if (!isStockkeeperAssignedToDoc(doc, actor)) {
      throw new AppHttpError(403, 'Anda tidak memiliki akses ke dokumen Surat Jalan ini.');
    }
    if (targetStatus === 'COMPLETED' && doc.stockPostedAt) {
      throw new AppHttpError(409, 'Stok Surat Jalan ini sudah diposting sebelumnya (idempoten).');
    }
    validateTransitionAllowed(doc.status);

    const items = doc.items || [];
    const nowIso = new Date(nowMs).toISOString();
    const nowWib = formatServerWibDateTime(nowMs);
    let stockPostRevision = doc.stockPostRevision;
    let stockPostedAt = doc.stockPostedAt;
    let completedAt = doc.completedAt;
    let cancelledAt = doc.cancelledAt;
    let linkedTxs = doc.linkedTransactions || [];

    if (targetStatus === 'COMPLETED') {
      const currentState = await params.readWarehouseStateFn();
      const { nextState, deltaEntry, postedTransactions } = applyCompletionToWarehouseState({
        currentState,
        doc,
        items,
        actor,
        nowMs,
      });
      await params.writeWarehouseStateFn(nextState, deltaEntry);
      params.syncMemoryWarehouseStateFn(nextState);
      invalidateServerStockIndexCache();
      stockPostRevision = nextState.revision;
      stockPostedAt = nowIso;
      completedAt = nowIso;
      linkedTxs = postedTransactions;

      // Persist stock transaction mirror in non-PG mode as well
      const existingStx = getKvConfig()
        ? (await kvGetJson<Array<Record<string, unknown>>>(SJ_TX_KV_KEY)).value || []
        : memoryStockTxs || readJsonFromPaths<Array<Record<string, unknown>>>('stock-tx.json', 'sgp-stock-tx.json') || [];
      const nextStx = [...postedTransactions, ...existingStx].slice(0, 3000);
      if (getKvConfig()) {
        await kvSetJson(SJ_TX_KV_KEY, nextStx).catch(() => {});
      } else {
        memoryStockTxs = nextStx;
        writeJsonToPaths('stock-tx.json', 'sgp-stock-tx.json', nextStx);
      }
    } else if (targetStatus === 'CANCELLED') {
      cancelledAt = nowIso;
    }

    const historyNote =
      targetStatus === 'CANCELLED'
        ? `Dibatalkan: ${cleanCancel}`
        : cleanNote || `Status diubah dari ${doc.status} menjadi ${targetStatus}`;

    const updatedDoc: SuratJalanDocDTO = {
      ...doc,
      status: targetStatus,
      cancelReason: targetStatus === 'CANCELLED' ? cleanCancel : doc.cancelReason,
      stockPostedAt,
      stockPostRevision,
      completedAt,
      cancelledAt,
      processedByUserId: actor.userId,
      processedByName: actorDisplay,
      updatedByUserId: actor.userId,
      updatedByName: actorDisplay,
      updatedAt: nowIso,
      updatedAtWib: nowWib,
      linkedTransactions: linkedTxs,
      statusHistory: [
        ...(doc.statusHistory || []),
        {
          id: makeStableId('sjh'),
          suratJalanId: id,
          fromStatus: doc.status,
          toStatus: targetStatus,
          note: historyNote,
          actorUserId: actor.userId,
          actorName: actorDisplay,
          actorEmail: actor.email,
          actorRole: actor.role,
          createdAt: nowIso,
          createdAtWib: nowWib,
        },
      ],
    };

    const nextDocs = docs.slice();
    nextDocs[idx] = updatedDoc;
    await writeSjDocsKvOrFile(nextDocs);
    return updatedDoc;
  });
}
