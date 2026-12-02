import { registerToastHandler } from '../state/store.ts';
import { computeWarehouseAnalysis, findMasterByBarcode, findMasterBySku } from '../core/stockEngine.ts';
import {
  addSupplierToWarehouse,
  buildSuratJalanDetailHtml,
  getAllSuppliers,
  isDefaultSupplier,
  normalizeSupplierName,
  normalizeSuratJalanRecord,
  removeSupplierFromWarehouse,
} from '../core/suratJalan.ts';
import { curData, writeWarehouseData } from '../core/warehouseRegistry.ts';
import { ICONS, THEME_KEY, appState, renderApp, safeGet, safeSet } from '../state/store.ts';
import { esc, fmtNum, normBarcode, normSku } from '../utils/format.ts';
import { byId } from '../utils/dom.ts';

export function iconSvg(name: string, cls?: string) {
  var body = ICONS[name] || '';
  return '<svg class="' + (cls || 'svg-ico') + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + body + '</svg>';
}

export function openMobileDrawer() {
  var dr = byId('mobile-drawer');
  if (dr) dr.classList.add('open');
}

export function closeMobileDrawer() {
  var dr = byId('mobile-drawer');
  if (dr) dr.classList.remove('open');
}

export function showToast(msg: string, type?: string) {
  var wrap = byId('toast-wrap');
  if (!wrap) return;
  var el = document.createElement('div');
  el.className = 'toast-pill' + (type ? ' ' + type : '');
  el.textContent = msg;
  wrap.appendChild(el);
  setTimeout(function () {
    if (el.parentNode) el.parentNode.removeChild(el);
  }, 3000);
}

export function applyTheme(mode) {
  var root = document.documentElement;
  if (mode === 'light' || mode === 'dark') {
    root.setAttribute('data-theme', mode);
  } else {
    root.removeAttribute('data-theme');
    mode = 'auto';
  }
  safeSet(THEME_KEY, mode);
  var lbl = byId('theme-label');
  var ico = byId('theme-icon');
  if (lbl) {
    lbl.textContent = mode === 'dark' ? 'Gelap' : (mode === 'light' ? 'Terang' : 'Otomatis');
  }
  if (ico) {
    ico.innerHTML = iconSvg(mode === 'dark' ? 'moon' : (mode === 'light' ? 'sun' : 'autoTheme'));
  }
}

export function cycleTheme() {
  var cur = safeGet(THEME_KEY, 'auto');
  var next = cur === 'auto' ? 'light' : (cur === 'light' ? 'dark' : 'auto');
  applyTheme(next);
  showToast('Tema diubah ke: ' + (next === 'dark' ? 'Gelap' : (next === 'light' ? 'Terang' : 'Otomatis Sistem')));
}


export function confirmDialog(title: string, msgHtml: string, onConfirm?: (() => void) | null, isDanger?: boolean) {
  var modal = byId('confirm-modal');
  byId('confirm-title').textContent = title || 'Konfirmasi';
  byId('confirm-message').innerHTML = msgHtml;
  var okBtn = byId('confirm-ok');
  okBtn.className = isDanger ? 'btn btn-danger' : 'btn btn-primary';
  appState.confirmCb = onConfirm;
  modal.classList.add('open');
  okBtn.focus();
}

export function closeConfirm() {
  byId('confirm-modal').classList.remove('open');
  appState.confirmCb = null;
}


export function openTextModal(opts) {
  var modal = byId('text-modal');
  byId('text-modal-title').textContent = opts.title || 'Salin Data';
  byId('text-modal-desc').textContent = opts.desc || '';
  var area = byId('text-modal-area');
  area.value = opts.text || '';
  area.readOnly = opts.readonly !== false;
  var btn = byId('text-modal-action');
  btn.textContent = opts.actionLabel || 'Salin ke Papan Klip';
  appState.textModalActionCb = opts.onAction || function () {
    copyTextarea(area);
  };
  var waLink = byId('text-modal-wa');
  if (waLink) {
    if (opts.whatsappUrl || opts.allowWhatsapp) {
      var syncWaHref = function () {
        waLink.href = opts.whatsappUrl || ('https://wa.me/?text=' + encodeURIComponent(area.value || ''));
      };
      syncWaHref();
      waLink.style.display = 'inline-flex';
      area.oninput = opts.whatsappUrl ? null : syncWaHref;
    } else {
      waLink.style.display = 'none';
      waLink.href = '#';
      area.oninput = null;
    }
  }
  modal.classList.add('open');
  if (opts.readonly !== false) {
    area.focus();
    area.select();
  } else {
    area.focus();
  }
}

export function closeTextModal() {
  byId('text-modal').classList.remove('open');
  appState.textModalActionCb = null;
  var waLink = byId('text-modal-wa');
  if (waLink) {
    waLink.style.display = 'none';
    waLink.href = '#';
  }
  var area = byId('text-modal-area');
  if (area) area.oninput = null;
}

export function copyTextarea(area) {
  var val = area.value;
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(val).then(function () {
      showToast('Berhasil disalin ke papan klip', 'ok');
    }).catch(function () {
      fallbackCopy(area);
    });
  } else {
    fallbackCopy(area);
  }
}

export function fallbackCopy(area) {
  area.select();
  area.setSelectionRange(0, area.value.length);
  try {
    document.execCommand('copy');
    showToast('Berhasil disalin ke papan klip', 'ok');
  } catch (e) {
    showToast('Pilih teks secara manual lalu tekan Ctrl+C', 'warn');
  }
}

export function toTSV(headers, rows) {
  var lines = [headers.join('\t')];
  rows.forEach(function (r) {
    lines.push(r.map(function (c) {
      return String(c == null ? '' : c).replace(/[\t\r\n]+/g, ' ');
    }).join('\t'));
  });
  return lines.join('\n');
}

export function openCopyTSV(title, headers, rows) {
  openTextModal({
    title: title,
    desc: 'Format TSV siap ditempel (Ctrl+V) langsung ke Google Sheets atau Excel (' + rows.length + ' baris).',
    text: toTSV(headers, rows),
    actionLabel: 'Salin TSV',
    readonly: true
  });
}

function resetDetailPrintBtn() {
  var printBtn = byId('detail-modal-print');
  if (printBtn) {
    printBtn.style.display = 'none';
    printBtn.onclick = null;
  }
  document.body.classList.remove('printing-surat-jalan');
}

export function closeDetailModal() {
  resetDetailPrintBtn();
  var m = byId('detail-modal');
  if (m) m.classList.remove('open');
}

export function openSkuDetailModal(sku: string, optBarcode?: string) {
  resetDetailPrintBtn();
  var d = curData();
  var an = computeWarehouseAnalysis(d);
  var ns = normSku(sku);
  var nb = normBarcode(optBarcode);
  var masterMatch = (nb && findMasterByBarcode(d.master, nb)) || findMasterBySku(d.master, ns);
  var titleEl = byId('detail-modal-title');
  var bodyEl = byId('detail-modal-body');

  var stockRows = an.rows.filter(function (r) {
    if (ns === '5000054' && nb) return normSku(r.sku) === ns && normBarcode(r.barcode) === nb;
    return normSku(r.sku) === ns;
  });
  var totalStock = stockRows.reduce(function (s, r) { return s + r.qty; }, 0);
  var nama = (masterMatch && masterMatch.nama) || (stockRows[0] && stockRows[0].nama) || ns;

  var batches = an.batchRows.filter(function (b) { return normSku(b.sku) === ns; });
  var defects = an.defectRows.filter(function (x) { return normSku(x.sku) === ns; });

  var txs = [];
  (d.masuk || []).forEach(function (r) {
    if (normSku(r.sku) === ns) txs.push({ tgl: r.tgl, jenis: 'Masuk', cls: 'badge-ok', lok: r.lok, qty: '+' + fmtNum(r.qty), ket: r.ket || '-', by: r.by || '-' });
  });
  (d.keluar || []).forEach(function (r) {
    if (normSku(r.sku) === ns) txs.push({ tgl: r.tgl, jenis: 'Keluar', cls: 'badge-warn', lok: r.lok, qty: '-' + fmtNum(r.qty), ket: r.ket || '-', by: r.by || '-' });
  });
  (d.pindah || []).forEach(function (r) {
    if (normSku(r.sku) === ns) txs.push({ tgl: r.tgl, jenis: 'Pindah', cls: 'badge-info', lok: r.dari + ' → ' + r.ke, qty: fmtNum(r.qty), ket: 'Mutasi Rak', by: r.by || '-' });
  });
  txs.sort(function (a, b) { return String(b.tgl || '').localeCompare(String(a.tgl || '')); });

  titleEl.textContent = 'Kartu Stok: ' + nama + ' (' + ns + ')';
  var out = '<div style="display:flex;flex-wrap:wrap;gap:8px;margin-bottom:14px">' +
    '<span class="badge badge-info">Total Stok Bagus: ' + fmtNum(totalStock) + ' PCS</span>' +
    (stockRows.map(function (r) { return '<span class="badge ' + (r.qty < 0 ? 'badge-err' : (r.qty <= d.min ? 'badge-warn' : 'badge-ok')) + '">' + esc(r.lok) + ': ' + fmtNum(r.qty) + '</span>'; }).join('')) +
    '</div>';

  out += '<h4 style="margin:0 0 8px;font-size:13px">Batch & Tanggal Expire Aktif (' + batches.length + ')</h4>';
  if (batches.length === 0) {
    out += '<p class="muted" style="margin:0 0 14px;font-size:13px">Belum ada catatan batch expire untuk SKU ini.</p>';
  } else {
    out += '<div class="table-wrap" style="max-height:170px;margin-bottom:14px"><table><thead><tr><th>Lokasi</th><th>Batch</th><th>Tgl Expire</th><th>Status</th><th class="right">Qty</th></tr></thead><tbody>';
    batches.forEach(function (b) {
      out += '<tr><td>' + esc(b.lok || '-') + '</td><td class="mono">' + esc(b.batch || '-') + '</td><td class="num">' + esc(b.exp || '-') + '</td><td><span class="badge ' + b.expInfo.badgeCls + '">' + esc(b.expInfo.label) + '</span></td><td class="right num">' + fmtNum(b.qty) + '</td></tr>';
    });
    out += '</tbody></table></div>';
  }

  out += '<h4 style="margin:0 0 8px;font-size:13px">Catatan Barang Defect (' + defects.length + ')</h4>';
  if (defects.length === 0) {
    out += '<p class="muted" style="margin:0 0 14px;font-size:13px">Tidak ada riwayat defect untuk produk ini.</p>';
  } else {
    out += '<div class="table-wrap" style="max-height:160px;margin-bottom:14px"><table><thead><tr><th>Tanggal</th><th>Lokasi</th><th>Kategori</th><th>Status</th><th class="right">Qty</th><th>Keterangan</th></tr></thead><tbody>';
    defects.slice().reverse().forEach(function (df) {
      out += '<tr><td class="num">' + esc(df.tgl) + '</td><td>' + esc(df.lok || '-') + '</td><td>' + esc(df.kategori) + '</td><td><span class="badge ' + (df.status === 'KARANTINA' ? 'badge-err' : 'badge-neutral') + '">' + esc(df.status) + '</span></td><td class="right num">' + fmtNum(df.qty) + '</td><td>' + esc(df.ket || '-') + '</td></tr>';
    });
    out += '</tbody></table></div>';
  }

  out += '<h4 style="margin:0 0 8px;font-size:13px">Riwayat Pergerakan Terakhir (' + txs.length + ')</h4>';
  if (txs.length === 0) {
    out += '<p class="muted" style="margin:0;font-size:13px">Belum ada transaksi pergerakan tercatat.</p>';
  } else {
    out += '<div class="table-wrap" style="max-height:210px"><table><thead><tr><th>Tanggal</th><th>Jenis</th><th>Lokasi</th><th class="right">Qty</th><th>Keterangan</th><th>Petugas</th></tr></thead><tbody>';
    txs.slice(0, 25).forEach(function (t) {
      out += '<tr><td class="num">' + esc(t.tgl || '-') + '</td><td><span class="badge ' + t.cls + '">' + esc(t.jenis) + '</span></td><td>' + esc(t.lok) + '</td><td class="right num">' + esc(t.qty) + '</td><td>' + esc(t.ket) + '</td><td>' + esc(t.by) + '</td></tr>';
    });
    out += '</tbody></table></div>';
  }

  bodyEl.innerHTML = out;
  byId('detail-modal').classList.add('open');
}

export interface SkuLocationBreakdownData {
  sku: string;
  barcodes: string[];
  nama: string;
  totalQty: number;
  locationCount: number;
  statusLabel: string;
  statusCls: string;
  isInvalidSku?: boolean;
  locations: Array<{ lok: string; sku: string; nama: string; qty: number }>;
}

export function openSkuLocationBreakdownModal(item: SkuLocationBreakdownData, allowFullHistory?: boolean) {
  resetDetailPrintBtn();
  var titleEl = byId('detail-modal-title');
  var bodyEl = byId('detail-modal-body');
  if (!titleEl || !bodyEl) return;

  var bcText = item.barcodes.length ? item.barcodes.join(', ') : '-';
  titleEl.textContent = 'Detail Stok Per Lokasi: ' + (item.nama || item.sku || 'SKU');

  var out = '<div style="display:flex;flex-wrap:wrap;gap:8px;margin-bottom:14px">' +
    '<span class="badge badge-info">SKU: <span class="mono">' + esc(item.sku || '-') + '</span></span>' +
    '<span class="badge badge-neutral">Barcode: <span class="mono">' + esc(bcText) + '</span></span>' +
    '<span class="badge ' + esc(item.statusCls) + '">' + esc(item.statusLabel) + ' · Total: ' + fmtNum(item.totalQty) + ' PCS</span>' +
    '<span class="badge badge-neutral">' + fmtNum(item.locationCount) + ' Lokasi Aktif</span>' +
    '</div>';

  if (!item.locations || item.locations.length === 0) {
    out += '<p class="muted" style="margin:0 0 12px;font-size:13px">Tidak ada rincian stok lokasi untuk SKU ini.</p>';
  } else {
    out += '<div class="table-wrap" style="max-height:360px"><table><thead><tr>' +
      '<th>Lokasi</th><th>SKU</th><th>Nama Barang</th><th class="right">Stok</th>' +
      '</tr></thead><tbody>';
    item.locations.forEach(function (locRow) {
      out += '<tr>' +
        '<td><span class="masuk-loc-pill">' + esc(locRow.lok) + '</span></td>' +
        '<td class="mono">' + esc(locRow.sku || '-') + '</td>' +
        '<td>' + esc(locRow.nama || item.nama || '-') + '</td>' +
        '<td class="right num"><strong>' + fmtNum(locRow.qty) + '</strong></td>' +
        '</tr>';
    });
    out += '</tbody></table></div>';
  }

  if (allowFullHistory && !item.isInvalidSku && item.sku) {
    out += '<div style="margin-top:14px;display:flex;justify-content:flex-end">' +
      '<button type="button" class="btn btn-sm" id="detail-open-full-history">Lihat Kartu Stok &amp; Riwayat Lengkap</button>' +
      '</div>';
  }

  bodyEl.innerHTML = out;
  var fullBtn = byId('detail-open-full-history');
  if (fullBtn) {
    fullBtn.addEventListener('click', function () {
      openSkuDetailModal(item.sku, item.barcodes[0] || '');
    });
  }
  byId('detail-modal').classList.add('open');
}

export function openSuratJalanDetailModal(targetRow: any, allRegisterRows: any[], warehouseName: string) {
  var titleEl = byId('detail-modal-title');
  var bodyEl = byId('detail-modal-body');
  var printBtn = byId('detail-modal-print');
  if (!titleEl || !bodyEl) return;

  var normalized = normalizeSuratJalanRecord(targetRow);
  var refLabel = normalized.po_delivery_number || normalized.noDoc || '-';
  titleEl.textContent = 'Detail Surat Jalan: ' + refLabel;
  bodyEl.innerHTML = buildSuratJalanDetailHtml(normalized, allRegisterRows || [], warehouseName);

  if (printBtn) {
    printBtn.style.display = 'inline-flex';
    printBtn.onclick = function () {
      document.body.classList.add('printing-surat-jalan');
      var cleaned = false;
      var cleanup = function () {
        if (cleaned) return;
        cleaned = true;
        document.body.classList.remove('printing-surat-jalan');
        window.removeEventListener('afterprint', cleanup);
      };
      window.addEventListener('afterprint', cleanup);
      try {
        window.print();
      } finally {
        setTimeout(cleanup, 1200);
      }
    };
  }
  byId('detail-modal').classList.add('open');
}

export function openSupplierManagerModal(opts?: {
  onSelectNewSupplier?: (supplier: string) => void;
}) {
  resetDetailPrintBtn();
  var modal = byId('detail-modal');
  var titleEl = byId('detail-modal-title');
  var bodyEl = byId('detail-modal-body');
  if (!modal || !titleEl || !bodyEl) return;

  titleEl.textContent = 'Tambah & Kelola Supplier';

  function renderModalContent() {
    var dNow = curData();
    var allSuppliers = getAllSuppliers(dNow);
    var customSet = new Set(
      (Array.isArray(dNow.suppliers) ? dNow.suppliers : []).map(normalizeSupplierName)
    );

    var rowsHtml = allSuppliers.map(function (sup, idx) {
      var isBuiltIn = isDefaultSupplier(sup);
      var isCustom = !isBuiltIn && customSet.has(normalizeSupplierName(sup));
      return '<tr>' +
        '<td class="num">' + (idx + 1) + '</td>' +
        '<td><strong>' + esc(sup) + '</strong></td>' +
        '<td>' + (isBuiltIn ? '<span class="badge badge-neutral">Bawaan</span>' : (isCustom ? '<span class="badge badge-info">Tambahan</span>' : '<span class="badge badge-neutral">Riwayat</span>')) + '</td>' +
        '<td class="right">' +
        (isCustom
          ? '<button type="button" class="btn btn-sm btn-danger" data-modal-del-supplier="' + esc(sup) + '">Hapus</button>'
          : '<span class="muted" style="font-size:11.5px">-</span>') +
        '</td>' +
        '</tr>';
    }).join('');

    bodyEl.innerHTML =
      '<form id="form-modal-add-supplier" novalidate style="margin-bottom:14px">' +
      '<div class="field" style="margin-bottom:8px">' +
      '<label for="sup-modal-input">Nama Supplier Baru <span style="color:var(--accent)">*</span></label>' +
      '<div class="scan-row">' +
      '<input id="sup-modal-input" type="text" class="input" maxlength="128" placeholder="Contoh: PT MAJU BERSAMA" autocomplete="off" required />' +
      '<button type="submit" class="btn btn-primary">Tambah Supplier</button>' +
      '</div>' +
      '</div>' +
      '<p class="form-hint" style="margin:0">Nama supplier otomatis dirapikan ke huruf besar dan langsung muncul di pilihan Supplier Surat Jalan.</p>' +
      '</form>' +
      '<div class="table-wrap" style="max-height:300px">' +
      '<table><thead><tr><th style="width:44px">No</th><th>Nama Supplier</th><th>Jenis</th><th class="right">Aksi</th></tr></thead>' +
      '<tbody>' + rowsHtml + '</tbody></table></div>';

    var form = byId('form-modal-add-supplier');
    var inp = byId('sup-modal-input') as HTMLInputElement | null;
    if (form) {
      form.addEventListener('submit', function (e) {
        e.preventDefault();
        var latest = curData();
        var res = addSupplierToWarehouse(latest, inp ? inp.value : '');
        if (res.ok === false) {
          showToast(res.error, 'warn');
          if (inp) inp.focus();
          return;
        }
        writeWarehouseData(appState.W.cur, latest);
        showToast('Supplier "' + res.supplier + '" berhasil ditambahkan', 'ok');
        if (opts && typeof opts.onSelectNewSupplier === 'function') {
          closeDetailModal();
          opts.onSelectNewSupplier(res.supplier);
          return;
        }
        renderApp();
        renderModalContent();
      });
    }

    bodyEl.querySelectorAll('[data-modal-del-supplier]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var targetSup = btn.getAttribute('data-modal-del-supplier') || '';
        if (!targetSup) return;
        var latest = curData();
        var res = removeSupplierFromWarehouse(latest, targetSup);
        if (res.ok === false) {
          showToast(res.error, 'warn');
          return;
        }
        writeWarehouseData(appState.W.cur, latest);
        showToast('Supplier "' + res.supplier + '" dihapus dari daftar tambahan', 'ok');
        renderApp();
        renderModalContent();
      });
    });

    if (inp) setTimeout(function () { inp.focus(); }, 20);
  }

  renderModalContent();
  modal.classList.add('open');
}

export function pageHeaderHtml(title: string, desc?: string, actionsHtml?: string) {
  return '<div class="page-head"><div><h1 class="page-title">' + esc(title) + '</h1><p class="page-desc">' + esc(desc) + '</p></div>' +
    (actionsHtml ? '<div class="page-actions">' + actionsHtml + '</div>' : '') + '</div>';
}


registerToastHandler(showToast);
