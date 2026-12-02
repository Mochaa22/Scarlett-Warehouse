import { filterActiveRecords, formatWibDateTime, getRecordTxTimestamp, recordAuditEvent, stampSoftDeleteMetadata } from '../core/auditTimestamp.ts';
import { getMasukInboundMatch, isMasukAncanthoDone } from '../core/cycleCountEngine.ts';
import { curData, getWhMeta, readWarehouseData, writeWarehouseData } from '../core/warehouseRegistry.ts';
import { appState, renderApp } from '../state/store.ts';
import { confirmDialog, openTextModal, showToast } from '../ui/feedback.ts';
import { esc, fmtNum, todayISO } from '../utils/format.ts';

export function openWhatsappSlipModal(title?: string, desc?: string, messageText?: string) {
  openTextModal({
    title: title || 'Slip & Laporan WhatsApp',
    desc: desc || 'Periksa atau sesuaikan pesan sebelum menyalin atau mengirim via WhatsApp.',
    text: messageText,
    actionLabel: 'Salin Pesan',
    readonly: false,
    allowWhatsapp: true
  });
}

export function buildDailyWhatsappReport(d, an) {
  var today = todayISO();
  var nowWib = formatWibDateTime() + ' WIB';
  var whName = getWhMeta(appState.W.cur).nama;
  var st = an.stats;
  var masukTodayRows = filterActiveRecords(d.masuk).filter(function (r) { return r.tgl === today; });
  var keluarTodayRows = filterActiveRecords(d.keluar).filter(function (r) { return r.tgl === today; });
  var pindahTodayRows = filterActiveRecords(d.pindah).filter(function (r) { return r.tgl === today; });

  var lines = [
    '*LAPORAN HARIAN GUDANG — ' + whName.toUpperCase() + '*',
    'Waktu Cetak: ' + nowWib + ' | Petugas: ' + (appState.W.user || '-'),
    '',
    '*1. BARANG MASUK*',
    '- Masuk hari ini: +' + fmtNum(st.masukToday) + ' PCS (' + fmtNum(masukTodayRows.length) + ' input)',
    '- Menunggu Ancantho: ' + fmtNum(st.masukPending) + ' baris (' + fmtNum(st.masukPendingPcs) + ' PCS)',
    '',
    '*2. ANTREAN INBOUND (MATCHING ANCANTHO)*',
    '- Match: ' + fmtNum(st.inboundMatched) + ' | Selisih: ' + fmtNum(st.inboundMismatch) + ' | Belum Diisi: ' + fmtNum(st.inboundUnfilled),
    '',
    '*3. BARANG KELUAR*',
    '- Keluar hari ini: -' + fmtNum(st.keluarToday) + ' PCS (' + fmtNum(keluarTodayRows.length) + ' input)',
    '- Menunggu Ancantho: ' + fmtNum(st.keluarPending) + ' baris',
    '',
    '*4. PERPINDAHAN BARANG*',
    '- Hari ini: ' + fmtNum(st.pindahTodayCount) + ' mutasi (' + fmtNum(st.pindahTodayQty) + ' PCS)',
    '',
    '*5. RINGKASAN STOK*',
    '- Total Stok Bagus: ' + fmtNum(st.totalPcs) + ' PCS (' + fmtNum(st.skuAktif) + ' SKU di ' + fmtNum(st.lokasiTerisi) + ' lokasi)'
  ];

  if (pindahTodayRows.length > 0) {
    lines.push('', '*Detail Pindah Hari Ini (Maks 8):*');
    pindahTodayRows.slice(-8).forEach(function (r) {
      lines.push('• [' + getRecordTxTimestamp(r) + '] ' + (r.nama || r.sku) + ': ' + r.dari + ' -> ' + r.ke + ' (' + fmtNum(r.qty) + ' PCS)');
    });
  }
  return lines.join('\n');
}

export function buildInboundWhatsappSlip(d, an) {
  var whName = getWhMeta(appState.W.cur).nama;
  var nowWib = formatWibDateTime() + ' WIB';
  var pending = filterActiveRecords(d.masuk).filter(function (r) { return !isMasukAncanthoDone(r); });
  var lines = [
    '*SLIP SERAH TERIMA INBOUND — ' + whName.toUpperCase() + '*',
    'Waktu Cetak: ' + nowWib,
    'Match: ' + fmtNum(an.stats.inboundMatched) + ' | Selisih: ' + fmtNum(an.stats.inboundMismatch) + ' | Belum Diisi: ' + fmtNum(an.stats.inboundUnfilled),
    ''
  ];
  if (pending.length === 0) {
    lines.push('Semua antrean inbound sudah Done di sistem Ancantho.');
  } else {
    pending.slice(0, 20).forEach(function (r, idx) {
      var im = getMasukInboundMatch(r);
      var inbTxt = im.hasInbound ? fmtNum(im.inboundQty) : 'Belum isi';
      lines.push((idx + 1) + '. [' + getRecordTxTimestamp(r) + '] [' + (r.lok || '-') + '] ' + (r.nama || r.sku) + ' | SK: ' + fmtNum(r.qty) + ' | Inbound: ' + inbTxt + ' (' + im.label + ')' + (r.exp ? ' | Exp ' + r.exp : ''));
    });
    if (pending.length > 20) lines.push('... +' + (pending.length - 20) + ' baris antrean lainnya');
  }
  return lines.join('\n');
}

export function buildKeluarWhatsappSlip(d) {
  var whName = getWhMeta(appState.W.cur).nama;
  var today = todayISO();
  var nowWib = formatWibDateTime() + ' WIB';
  var rows = filterActiveRecords(d.keluar).filter(function (r) { return r.tgl === today || !isMasukAncanthoDone(r); });
  var lines = [
    '*SLIP BARANG KELUAR — ' + whName.toUpperCase() + '*',
    'Waktu Cetak: ' + nowWib,
    ''
  ];
  if (rows.length === 0) {
    lines.push('Belum ada transaksi barang keluar hari ini.');
  } else {
    rows.slice(-20).forEach(function (r, idx) {
      lines.push((idx + 1) + '. [' + getRecordTxTimestamp(r) + '] [' + (r.lok || '-') + '] ' + (r.nama || r.sku) + ' | -' + fmtNum(r.qty) + ' PCS | SK: ' + (r.by || '-') + ' | ' + (isMasukAncanthoDone(r) ? 'Done' : 'Menunggu Admin'));
    });
  }
  return lines.join('\n');
}

export function buildPindahWhatsappSlip(d: any, singleRow?: any) {
  var whName = getWhMeta(appState.W.cur).nama;
  var today = todayISO();
  var nowWib = formatWibDateTime() + ' WIB';
  if (singleRow) {
    return [
      '*SLIP PERPINDAHAN BARANG — ' + whName.toUpperCase() + '*',
      'Waktu Transaksi: ' + getRecordTxTimestamp(singleRow) + ' WIB',
      'Produk: ' + (singleRow.nama || singleRow.sku) + ' (' + (singleRow.barcode || singleRow.sku || '-') + ')',
      'Dari Lokasi: ' + singleRow.dari,
      'Ke Lokasi: ' + singleRow.ke,
      'Expiry Date: ' + (singleRow.exp || '-'),
      'Qty: ' + fmtNum(singleRow.qty) + ' PCS',
      'Petugas: ' + (singleRow.by || appState.W.user || '-')
    ].join('\n');
  }
  var rows = filterActiveRecords(d.pindah).filter(function (r) { return r.tgl === today; });
  var lines = [
    '*LAPORAN PERPINDAHAN BARANG — ' + whName.toUpperCase() + '*',
    'Waktu Cetak: ' + nowWib,
    ''
  ];
  if (rows.length === 0) {
    lines.push('Belum ada perpindahan barang tercatat hari ini.');
  } else {
    rows.slice(-20).forEach(function (r, idx) {
      lines.push((idx + 1) + '. [' + getRecordTxTimestamp(r) + '] ' + (r.nama || r.sku) + ' | ' + r.dari + ' -> ' + r.ke +
        (r.exp ? ' | Exp ' + r.exp : '') + ' | ' + fmtNum(r.qty) + ' PCS (' + (r.by || '-') + ')');
    });
  }
  return lines.join('\n');
}

// === SOFT DELETE TRANSAKSI (TERMASUK TRANSFER GUDANG ATOMIK) ===
const MODULE_FOR_TYPE: Record<string, string> = {
  masuk: 'BARANG_MASUK',
  keluar: 'BARANG_KELUAR',
  pindah: 'PINDAH_LOKASI',
  defect: 'DEFECT',
  batches: 'BATCH_EXPIRE',
  inboundRegister: 'SURAT_JALAN',
};

export function removeTxSafely(type, id) {
  var d = curData();
  var list = filterActiveRecords(d[type]);
  var target = null;
  for (var i = 0; i < list.length; i++) {
    if (list[i].id === id) { target = list[i]; break; }
  }
  if (!target) return;

  if (target.pairId) {
    var partnerName = target.partnerWhId ? getWhMeta(target.partnerWhId).nama : 'gudang pasangan';
    confirmDialog(
      'Hapus Transfer Antar-Gudang',
      '<p style="margin:0">Transaksi ini terhubung dengan <strong>' + esc(partnerName) + '</strong>. Transfer tidak boleh dihapus sebelah saja. Menghapus transaksi ini akan menandai hapus (soft delete) di kedua sisi agar total stok tetap seimbang dan jejak audit tetap tersimpan.</p>',
      function () {
        var nowMs = Date.now();
        var dNow = curData();
        (dNow[type] || []).forEach(function (x) {
          if (x.pairId === target.pairId && !x.deleted_at) {
            var beforeSnap = Object.assign({}, x);
            stampSoftDeleteMetadata(x, { nowMs: nowMs });
            recordAuditEvent(dNow, {
              module: 'TRANSFER_GUDANG',
              action: 'SOFT_DELETE',
              entityId: x.id,
              entityLabel: (x.nama || x.sku) + ' (' + fmtNum(x.qty) + ' PCS)',
              summary: 'Soft delete transfer antar-gudang: ' + (x.nama || x.sku) + ' (' + fmtNum(x.qty) + ' PCS)',
              nowMs: nowMs,
              before: beforeSnap,
              after: x
            });
          }
        });
        writeWarehouseData(appState.W.cur, dNow);
        if (target.partnerWhId && appState.W.list.some(function (w) { return w.id === target.partnerWhId; })) {
          var pd = readWarehouseData(target.partnerWhId);
          var pType = type === 'keluar' ? 'masuk' : 'keluar';
          (pd[pType] || []).forEach(function (x) {
            if (x.pairId === target.pairId && !x.deleted_at) {
              var pBefore = Object.assign({}, x);
              stampSoftDeleteMetadata(x, { nowMs: nowMs });
              recordAuditEvent(pd, {
                warehouseId: target.partnerWhId,
                module: 'TRANSFER_GUDANG',
                action: 'SOFT_DELETE',
                entityId: x.id,
                entityLabel: (x.nama || x.sku) + ' (' + fmtNum(x.qty) + ' PCS)',
                summary: 'Soft delete pasangan transfer antar-gudang: ' + (x.nama || x.sku) + ' (' + fmtNum(x.qty) + ' PCS)',
                nowMs: nowMs,
                before: pBefore,
                after: x
              });
            }
          });
          writeWarehouseData(target.partnerWhId, pd);
        }
        showToast('Pasangan transfer ditandai hapus (soft delete) pada ' + formatWibDateTime(nowMs) + ' WIB', 'ok');
        renderApp();
      },
      true
    );
  } else {
    confirmDialog(
      'Hapus Baris Transaksi',
      '<p style="margin:0">Yakin ingin menghapus catatan <strong>' + esc(target.nama || target.sku) + '</strong> (' + fmtNum(target.qty) + ' PCS)? Data akan diarsipkan dengan status soft delete dan tercatat di Audit Trail.</p>',
      function () {
        var nowMs = Date.now();
        var dNow = curData();
        var targetRow = (dNow[type] || []).find(function (x) { return x.id === id; });
        if (targetRow && !targetRow.deleted_at) {
          var beforeSnap = Object.assign({}, targetRow);
          stampSoftDeleteMetadata(targetRow, { nowMs: nowMs });
          recordAuditEvent(dNow, {
            module: MODULE_FOR_TYPE[type] || String(type || '').toUpperCase(),
            action: 'SOFT_DELETE',
            entityId: targetRow.id,
            entityLabel: (targetRow.nama || targetRow.sku || '-') + ' (' + fmtNum(targetRow.qty || 0) + ' PCS)',
            summary: 'Menghapus transaksi ' + type + ': ' + (targetRow.nama || targetRow.sku) + ' (' + fmtNum(targetRow.qty || 0) + ' PCS)',
            nowMs: nowMs,
            before: beforeSnap,
            after: targetRow
          });
        }
        if (type === 'masuk') {
          (dNow.batches || []).forEach(function (b) {
            if (b.masukId === id && !b.deleted_at) stampSoftDeleteMetadata(b, { nowMs: nowMs });
          });
        }
        if (type === 'keluar' && target.defectRefId) {
          (dNow.defect || []).forEach(function (x) {
            if (x.id === target.defectRefId && !x.deleted_at) stampSoftDeleteMetadata(x, { nowMs: nowMs });
          });
        }
        if (type === 'defect') {
          if (target.keluarId) {
            (dNow.keluar || []).forEach(function (x) {
              if (x.id === target.keluarId && !x.deleted_at) stampSoftDeleteMetadata(x, { nowMs: nowMs });
            });
          }
          if (target.repackMasukId) {
            (dNow.masuk || []).forEach(function (x) {
              if (x.id === target.repackMasukId && !x.deleted_at) stampSoftDeleteMetadata(x, { nowMs: nowMs });
            });
          }
        }
        writeWarehouseData(appState.W.cur, dNow);
        showToast('Catatan ditandai hapus pada ' + formatWibDateTime(nowMs) + ' WIB', 'ok');
        renderApp();
      },
      true
    );
  }
}
