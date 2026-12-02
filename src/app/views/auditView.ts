import {
  clearSoftDeleteMetadata,
  formatLegacyOrWibTimestamp,
  formatWibDate,
  recordAuditEvent,
  trimAuditLogs,
  type AuditLogEntry,
} from '../core/auditTimestamp.ts';
import { getWhMeta, writeWarehouseData } from '../core/warehouseRegistry.ts';
import { appState, renderApp } from '../state/store.ts';
import { confirmDialog, openCopyTSV, showToast } from '../ui/feedback.ts';
import { byId } from '../utils/dom.ts';
import { esc, fmtNum, normBarcode, normLoc, normSku } from '../utils/format.ts';

function actionBadgeClass(action: string): string {
  const a = String(action || '').toUpperCase();
  if (a.includes('DELETE')) return 'badge-err';
  if (a === 'CREATE' || a === 'RESTORE' || a === 'BULK_IMPORT') return 'badge-ok';
  if (a.includes('SUBMIT') || a.includes('ADJUST') || a.includes('CLOSE')) return 'badge-warn';
  return 'badge-info';
}

function getWibIsoDateFromEntry(entry: AuditLogEntry): string {
  const s = String(entry.timestamp_wib || '').trim();
  const m = /^(\d{2})\/(\d{2})\/(\d{4})/.exec(s);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  if (typeof entry.timestamp_ms === 'number' && Number.isFinite(entry.timestamp_ms) && entry.timestamp_ms > 0) {
    const wib = new Date(entry.timestamp_ms + 7 * 60 * 60 * 1000);
    const yyyy = wib.getUTCFullYear();
    const mm = String(wib.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(wib.getUTCDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
  }
  return '';
}

function formatDiffVal(v: unknown): string {
  if (v === undefined || v === null || v === '') return '-';
  if (typeof v === 'object') {
    try {
      return JSON.stringify(v);
    } catch {
      return String(v);
    }
  }
  return String(v);
}

function openAuditDiffModal(entry: AuditLogEntry): void {
  const printBtn = byId('detail-modal-print');
  if (printBtn) {
    printBtn.style.display = 'none';
    printBtn.onclick = null;
  }
  document.body.classList.remove('printing-surat-jalan');

  const titleEl = byId('detail-modal-title');
  const bodyEl = byId('detail-modal-body');
  const modalEl = byId('detail-modal');
  if (!titleEl || !bodyEl || !modalEl) return;

  titleEl.textContent = 'Detail Riwayat Aktivitas · ' + (entry.module || 'SYSTEM');

  const beforeObj = entry.before && typeof entry.before === 'object' ? entry.before : null;
  const afterObj = entry.after && typeof entry.after === 'object' ? entry.after : null;
  const keySet = new Set<string>([
    ...(beforeObj ? Object.keys(beforeObj) : []),
    ...(afterObj ? Object.keys(afterObj) : []),
  ]);

  const changedRows: Array<{ key: string; beforeStr: string; afterStr: string; changed: boolean }> = [];
  keySet.forEach((k) => {
    const bv = beforeObj ? beforeObj[k] : undefined;
    const av = afterObj ? afterObj[k] : undefined;
    const bs = formatDiffVal(bv);
    const as = formatDiffVal(av);
    changedRows.push({
      key: k,
      beforeStr: bs,
      afterStr: as,
      changed: bs !== as,
    });
  });

  changedRows.sort((a, b) => Number(b.changed) - Number(a.changed));

  const diffTableHtml =
    changedRows.length === 0
      ? '<p class="muted" style="margin:0 0 12px;font-size:13px">Tidak ada snapshot field sebelum/sesudah untuk aktivitas ini.</p>'
      : '<div class="table-wrap" style="max-height:260px;margin-bottom:14px">' +
        '<table><thead><tr><th>Field</th><th>Sebelum Perubahan</th><th>Setelah Perubahan</th></tr></thead><tbody>' +
        changedRows
          .map((r) => {
            const rowCls = r.changed ? ' style="background:rgba(245,158,11,0.08)"' : '';
            return (
              `<tr${rowCls}>` +
              `<td class="mono" style="font-size:12px"><strong>${esc(r.key)}</strong></td>` +
              `<td style="font-size:12px;word-break:break-word">${esc(r.beforeStr)}</td>` +
              `<td style="font-size:12px;word-break:break-word">${r.changed ? '<strong>' + esc(r.afterStr) + '</strong>' : esc(r.afterStr)}</td>` +
              '</tr>'
            );
          })
          .join('') +
        '</tbody></table></div>';

  const beforeJson = beforeObj ? JSON.stringify(beforeObj, null, 2) : 'null (record baru)';
  const afterJson = afterObj ? JSON.stringify(afterObj, null, 2) : 'null (record dihapus)';

  bodyEl.innerHTML =
    '<div style="display:flex;flex-wrap:wrap;gap:8px;margin-bottom:12px">' +
    `<span class="badge badge-info">${esc(entry.module)}</span>` +
    `<span class="badge ${actionBadgeClass(entry.action)}">${esc(entry.action)}</span>` +
    `<span class="badge badge-neutral">${esc(entry.source === 'server' ? 'Server Verified' : 'Client + Synced')}</span>` +
    '</div>' +
    '<div class="sj-detail-grid" style="margin-bottom:14px">' +
    `<div class="sj-detail-item"><div class="sj-detail-label">Waktu Aktivitas (WIB)</div><div class="sj-detail-val mono">${esc(formatLegacyOrWibTimestamp(entry.timestamp_wib))} WIB</div></div>` +
    `<div class="sj-detail-item"><div class="sj-detail-label">User / Pelaku</div><div class="sj-detail-val">${esc(entry.actor || '-')} (${esc(entry.role || '-')})</div></div>` +
    `<div class="sj-detail-item"><div class="sj-detail-label">Entitas / Item</div><div class="sj-detail-val">${esc(entry.entityLabel || entry.entityId || '-')}</div></div>` +
    `<div class="sj-detail-item"><div class="sj-detail-label">ID Entitas</div><div class="sj-detail-val mono">${esc(entry.entityId || '-')}</div></div>` +
    `<div class="sj-detail-item" style="grid-column:1 / -1"><div class="sj-detail-label">Ringkasan Aktivitas</div><div class="sj-detail-val">${esc(entry.summary || '-')}</div></div>` +
    '</div>' +
    '<h4 style="margin:0 0 8px;font-size:13px">Perbandingan Field Sebelum vs Sesudah</h4>' +
    diffTableHtml +
    '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:10px">' +
    '<div><div class="sj-detail-label" style="margin-bottom:4px">Snapshot Sebelum (Before)</div>' +
    `<pre class="mono" style="margin:0;padding:10px;border-radius:8px;background:var(--bg-subtle,rgba(128,128,128,0.08));font-size:11.5px;max-height:200px;overflow:auto;white-space:pre-wrap;word-break:break-word">${esc(beforeJson)}</pre></div>` +
    '<div><div class="sj-detail-label" style="margin-bottom:4px">Snapshot Sesudah (After)</div>' +
    `<pre class="mono" style="margin:0;padding:10px;border-radius:8px;background:var(--bg-subtle,rgba(128,128,128,0.08));font-size:11.5px;max-height:200px;overflow:auto;white-space:pre-wrap;word-break:break-word">${esc(afterJson)}</pre></div>` +
    '</div>';

  modalEl.classList.add('open');
}

function canRestoreSoftDelete(d: any, entry: AuditLogEntry): boolean {
  if (!entry || entry.action !== 'SOFT_DELETE') return false;
  const mod = String(entry.module || '').toUpperCase();
  const eid = String(entry.entityId || '');
  if (!eid) return false;

  if (mod === 'MASTER_LOKASI') {
    const locKey = normLoc(eid);
    return Boolean(locKey && !(d.lokasi || []).some((l: string) => normLoc(l) === locKey));
  }
  if (mod === 'SUPPLIER') {
    const supKey = eid.trim().toUpperCase().replace(/\s+/g, ' ');
    return Boolean(
      supKey &&
        !(d.suppliers || []).some(
          (s: string) => String(s || '').trim().toUpperCase().replace(/\s+/g, ' ') === supKey
        )
    );
  }

  const fieldMap: Record<string, string> = {
    BARANG_MASUK: 'masuk',
    BARANG_KELUAR: 'keluar',
    PINDAH_LOKASI: 'pindah',
    DEFECT: 'defect',
    BATCH_EXPIRE: 'batches',
    SURAT_JALAN: 'inboundRegister',
    CYCLE_COUNT: 'cycleCounts',
    MASTER_BARANG: 'master',
  };
  const arrName = fieldMap[mod];
  if (!arrName || !Array.isArray(d[arrName])) return false;

  return d[arrName].some((rec: any) => {
    if (!rec || !rec.deleted_at) return false;
    if (rec.id && String(rec.id) === eid) return true;
    if (mod === 'MASTER_BARANG') {
      const mk = normSku(rec.sku) + '|' + normBarcode(rec.barcode);
      return mk === eid;
    }
    return false;
  });
}

function restoreSoftDeletedEntry(d: any, entry: AuditLogEntry): boolean {
  const mod = String(entry.module || '').toUpperCase();
  const eid = String(entry.entityId || '');
  if (!eid) return false;

  if (mod === 'MASTER_LOKASI') {
    const locKey = normLoc(eid);
    if (!locKey) return false;
    if (!Array.isArray(d.lokasi)) d.lokasi = [];
    if (!d.lokasi.some((l: string) => normLoc(l) === locKey)) {
      d.lokasi.push(locKey);
    }
    if (d.lokasiMeta && d.lokasiMeta[locKey]) {
      clearSoftDeleteMetadata(d.lokasiMeta[locKey]);
    }
    recordAuditEvent(d, {
      module: mod,
      action: 'RESTORE',
      entityId: locKey,
      entityLabel: locKey,
      summary: `Memulihkan lokasi rak ${locKey}`,
      before: entry.after,
      after: { lokasi: locKey, restored: true },
    });
    return true;
  }

  if (mod === 'SUPPLIER') {
    const supKey = eid.trim().toUpperCase().replace(/\s+/g, ' ');
    if (!supKey) return false;
    if (!Array.isArray(d.suppliers)) d.suppliers = [];
    if (
      !d.suppliers.some(
        (s: string) => String(s || '').trim().toUpperCase().replace(/\s+/g, ' ') === supKey
      )
    ) {
      d.suppliers.push(supKey);
    }
    if (d.supplierMeta && d.supplierMeta[supKey]) {
      clearSoftDeleteMetadata(d.supplierMeta[supKey]);
    }
    recordAuditEvent(d, {
      module: mod,
      action: 'RESTORE',
      entityId: supKey,
      entityLabel: supKey,
      summary: `Memulihkan supplier ${supKey}`,
      before: entry.after,
      after: { supplier: supKey, restored: true },
    });
    return true;
  }

  const fieldMap: Record<string, string> = {
    BARANG_MASUK: 'masuk',
    BARANG_KELUAR: 'keluar',
    PINDAH_LOKASI: 'pindah',
    DEFECT: 'defect',
    BATCH_EXPIRE: 'batches',
    SURAT_JALAN: 'inboundRegister',
    CYCLE_COUNT: 'cycleCounts',
    MASTER_BARANG: 'master',
  };
  const arrName = fieldMap[mod];
  if (!arrName || !Array.isArray(d[arrName])) return false;

  const target = d[arrName].find((rec: any) => {
    if (!rec || !rec.deleted_at) return false;
    if (rec.id && String(rec.id) === eid) return true;
    if (mod === 'MASTER_BARANG') {
      const mk = normSku(rec.sku) + '|' + normBarcode(rec.barcode);
      return mk === eid;
    }
    return false;
  });
  if (!target) return false;

  const beforeSnap = { ...target };
  clearSoftDeleteMetadata(target);
  recordAuditEvent(d, {
    module: mod,
    action: 'RESTORE',
    entityId: eid,
    entityLabel: entry.entityLabel || eid,
    summary: `Memulihkan data ${mod.toLowerCase().replace(/_/g, ' ')}: ${entry.entityLabel || eid}`,
    before: beforeSnap,
    after: target,
  });
  return true;
}

export function renderAuditTrail(root: HTMLElement, d: any, _an: any): void {
  const f = appState.auditFilter;
  const allLogs: AuditLogEntry[] = trimAuditLogs(Array.isArray(d.auditLogs) ? d.auditLogs : []);
  const whName = getWhMeta(appState.W.cur).nama;
  const todayWib = formatWibDate(Date.now());

  const modules = Array.from(new Set(allLogs.map((l) => String(l.module || '').trim()).filter(Boolean))).sort();
  const actions = Array.from(new Set(allLogs.map((l) => String(l.action || '').trim()).filter(Boolean))).sort();
  const actors = Array.from(new Set(allLogs.map((l) => String(l.actor || '').trim()).filter(Boolean))).sort();

  const todayCount = allLogs.filter((l) => String(l.timestamp_wib || '').startsWith(todayWib)).length;
  const deleteCount = allLogs.filter((l) => l.action === 'SOFT_DELETE' || l.action === 'DELETE').length;

  function getFilteredLogs(): AuditLogEntry[] {
    const q = String(f.q || '').trim().toLowerCase();
    return allLogs.filter((l) => {
      if (f.module && f.module !== 'all' && l.module !== f.module) return false;
      if (f.action && f.action !== 'all' && l.action !== f.action) return false;
      if (f.actor && l.actor !== f.actor) return false;
      const isoDate = getWibIsoDateFromEntry(l);
      if (f.from && isoDate && isoDate < f.from) return false;
      if (f.to && isoDate && isoDate > f.to) return false;
      if (q) {
        const hay = [
          l.timestamp_wib,
          l.module,
          l.action,
          l.entityId,
          l.entityLabel,
          l.summary,
          l.actor,
          l.role,
          l.source,
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  root.innerHTML = `
    <div class="page-head">
      <div>
        <h2>Riwayat Aktivitas &amp; Audit Trail</h2>
        <p>Jejak otomatis seluruh input, perubahan, transaksi, dan penghapusan (standar waktu WIB / Asia/Jakarta UTC+7 · ${esc(whName)}).</p>
      </div>
      <div class="toolbar">
        <button type="button" class="btn btn-sm" id="audit-copy-tsv">Salin TSV Audit</button>
        <button type="button" class="btn btn-sm" id="audit-reset-filter">Reset Filter</button>
      </div>
    </div>

    <div class="kpi-grid" style="margin-bottom:14px">
      <div class="kpi-card">
        <div class="kpi-lbl">Total Log Tersimpan</div>
        <div class="kpi-val">${fmtNum(allLogs.length)}</div>
        <div class="kpi-sub">Maks. 1.500 log terbaru per gudang</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-lbl">Aktivitas Hari Ini (WIB)</div>
        <div class="kpi-val">${fmtNum(todayCount)}</div>
        <div class="kpi-sub">${esc(todayWib)}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-lbl">Riwayat Hapus (Soft Delete)</div>
        <div class="kpi-val">${fmtNum(deleteCount)}</div>
        <div class="kpi-sub">Dapat diaudit &amp; dipulihkan</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-lbl">User / Pelaku Tercatat</div>
        <div class="kpi-val">${fmtNum(actors.length)}</div>
        <div class="kpi-sub">Otomatis dari akun aktif</div>
      </div>
    </div>

    <div class="card">
      <div class="card-head">
        <h3>Filter Jejak Aktivitas</h3>
        <span class="muted" id="audit-count-label" style="font-size:12.5px"></span>
      </div>
      <div class="filter-bar" style="flex-wrap:wrap;gap:8px;margin-bottom:12px">
        <div style="position:relative;flex:1;min-width:220px">
          <input id="audit-q" type="search" class="input" placeholder="Cari waktu, modul, SKU/barang, ringkasan, pelaku…" value="${esc(f.q)}" />
        </div>
        <select id="audit-mod" class="select" style="min-width:155px">
          <option value="all">Semua Modul</option>
          ${modules.map((m) => `<option value="${esc(m)}"${f.module === m ? ' selected' : ''}>${esc(m)}</option>`).join('')}
        </select>
        <select id="audit-act" class="select" style="min-width:140px">
          <option value="all">Semua Aksi</option>
          ${actions.map((a) => `<option value="${esc(a)}"${f.action === a ? ' selected' : ''}>${esc(a)}</option>`).join('')}
        </select>
        <select id="audit-actor" class="select" style="min-width:150px">
          <option value="">Semua Pelaku</option>
          ${actors.map((u) => `<option value="${esc(u)}"${f.actor === u ? ' selected' : ''}>${esc(u)}</option>`).join('')}
        </select>
        <input id="audit-from" type="date" class="input" value="${esc(f.from)}" title="Dari Tanggal (WIB)" />
        <input id="audit-to" type="date" class="input" value="${esc(f.to)}" title="Sampai Tanggal (WIB)" />
      </div>

      <div id="audit-table-wrap"></div>
    </div>
  `;

  function paintTable(): void {
    const filtered = getFilteredLogs();
    const lbl = byId('audit-count-label');
    if (lbl) lbl.textContent = `Menampilkan ${fmtNum(filtered.length)} dari ${fmtNum(allLogs.length)} aktivitas`;

    const wrap = byId('audit-table-wrap');
    if (!wrap) return;
    if (filtered.length === 0) {
      wrap.innerHTML =
        '<div class="empty-state" style="padding:28px 16px"><p>Belum ada catatan aktivitas yang cocok dengan filter saat ini.</p></div>';
      return;
    }

    const shown = filtered.slice(0, 300);
    wrap.innerHTML =
      '<div class="table-wrap"><table><thead><tr>' +
      '<th>Waktu (WIB)</th><th>Modul</th><th>Aksi</th><th>Entitas / Item</th><th>Ringkasan Perubahan</th><th>User (Pelaku)</th><th class="right">Aksi</th>' +
      '</tr></thead><tbody>' +
      shown
        .map((l) => {
          const restorable = canRestoreSoftDelete(d, l);
          return (
            '<tr>' +
            `<td class="num ts-cell">${esc(l.timestamp_wib || '-')}</td>` +
            `<td><span class="badge badge-neutral">${esc(l.module)}</span></td>` +
            `<td><span class="badge ${actionBadgeClass(l.action)}">${esc(l.action)}</span></td>` +
            `<td style="max-width:200px"><strong>${esc(l.entityLabel || l.entityId || '-')}</strong>` +
            (l.entityId && l.entityLabel !== l.entityId
              ? `<div class="muted mono" style="font-size:11px">${esc(l.entityId)}</div>`
              : '') +
            '</td>' +
            `<td style="max-width:300px;font-size:12.5px">${esc(l.summary || '-')}</td>` +
            `<td><div>${esc(l.actor || '-')}</div><div class="muted" style="font-size:11px">${esc(l.role || '')}</div></td>` +
            '<td class="right" style="white-space:nowrap">' +
            `<button type="button" class="btn btn-sm" data-audit-detail="${esc(l.id)}">Detail Diff</button>` +
            (restorable
              ? ` <button type="button" class="btn btn-sm btn-primary" data-audit-restore="${esc(l.id)}">Pulihkan</button>`
              : '') +
            '</td>' +
            '</tr>'
          );
        })
        .join('') +
      '</tbody></table></div>' +
      (filtered.length > 300
        ? `<p class="muted" style="margin:8px 0 0;font-size:12px">Menampilkan 300 log terbaru dari ${fmtNum(filtered.length)} hasil. Gunakan filter untuk mempersempit pencarian.</p>`
        : '');

    wrap.querySelectorAll('[data-audit-detail]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-audit-detail') || '';
        const found = filtered.find((x) => x.id === id);
        if (found) openAuditDiffModal(found);
      });
    });

    wrap.querySelectorAll('[data-audit-restore]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-audit-restore') || '';
        const found = filtered.find((x) => x.id === id);
        if (!found) return;
        confirmDialog(
          'Pulihkan Data Terhapus?',
          `Data <strong>${esc(found.entityLabel || found.entityId)}</strong> pada modul <strong>${esc(found.module)}</strong> akan dipulihkan ke daftar aktif.`,
          () => {
            if (restoreSoftDeletedEntry(d, found)) {
              writeWarehouseData(appState.W.cur, d);
              showToast('Data berhasil dipulihkan dan dicatat di Audit Trail', 'ok');
              renderApp();
            } else {
              showToast('Data tidak ditemukan atau sudah dipulihkan sebelumnya.', 'warn');
            }
          },
          false
        );
      });
    });
  }

  byId('audit-q')?.addEventListener('input', (e) => {
    f.q = (e.target as HTMLInputElement).value;
    paintTable();
  });
  byId('audit-mod')?.addEventListener('change', (e) => {
    f.module = (e.target as HTMLSelectElement).value;
    paintTable();
  });
  byId('audit-act')?.addEventListener('change', (e) => {
    f.action = (e.target as HTMLSelectElement).value;
    paintTable();
  });
  byId('audit-actor')?.addEventListener('change', (e) => {
    f.actor = (e.target as HTMLSelectElement).value;
    paintTable();
  });
  byId('audit-from')?.addEventListener('change', (e) => {
    f.from = (e.target as HTMLInputElement).value;
    paintTable();
  });
  byId('audit-to')?.addEventListener('change', (e) => {
    f.to = (e.target as HTMLInputElement).value;
    paintTable();
  });

  byId('audit-reset-filter')?.addEventListener('click', () => {
    appState.auditFilter = { q: '', module: 'all', action: 'all', actor: '', from: '', to: '' };
    renderApp();
  });

  byId('audit-copy-tsv')?.addEventListener('click', () => {
    const filtered = getFilteredLogs();
    openCopyTSV(
      `Audit Trail · ${whName}`,
      ['Waktu (WIB)', 'Modul', 'Aksi', 'Entitas', 'ID Entitas', 'Ringkasan', 'Pelaku', 'Role', 'Sumber'],
      filtered.map((l) => [
        l.timestamp_wib,
        l.module,
        l.action,
        l.entityLabel,
        l.entityId,
        l.summary,
        l.actor,
        l.role,
        l.source,
      ])
    );
  });

  paintTable();
}
