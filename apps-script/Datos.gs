/**
 * Persistencia en Google Sheets (reemplaza a MongoDB).
 *
 *   movimientos: id | chat_id | tipo | monto | categoria | mensaje_original | fecha
 *   categorias:  nombre | fecha
 *
 * Los textos se guardan con un apóstrofo delante para que Sheets nunca los
 * interprete como fórmulas o números (un mensaje que empiece con "=" queda como texto).
 */

let baseAbierta_ = null;

function base_() {
  if (!baseAbierta_) baseAbierta_ = SpreadsheetApp.openById(propObligatoria_('SPREADSHEET_ID'));
  return baseAbierta_;
}

function hoja_(nombre) {
  const sh = base_().getSheetByName(nombre);
  if (!sh) throw new Error('No existe la hoja "' + nombre + '" en la base de datos. Ejecuta instalar().');
  return sh;
}

function comoTexto_(valor) {
  return "'" + String(valor == null ? '' : valor);
}

/** Id de 24 caracteres hexadecimales, como los ObjectId de MongoDB. */
function nuevoId_() {
  return Utilities.getUuid().replace(/-/g, '').slice(0, 24).toLowerCase();
}

// === Movimientos ===

function leerMovimientos_() {
  const valores = hoja_(HOJA_MOVIMIENTOS).getDataRange().getValues();
  const movs = [];
  for (let i = 1; i < valores.length; i++) {
    const r = valores[i];
    if (r[0] === '' && r[2] === '') continue;
    movs.push({
      id: String(r[0]),
      chat_id: r[1],
      tipo: String(r[2]),
      monto: Number(r[3]) || 0,
      categoria: String(r[4]),
      mensaje_original: String(r[5]),
      fecha: r[6] instanceof Date ? r[6] : (r[6] ? new Date(r[6]) : null),
    });
  }
  return movs;
}

function guardarMovimiento_(chatId, tipo, monto, categoria, mensajeOriginal) {
  const id = nuevoId_();
  hoja_(HOJA_MOVIMIENTOS).appendRow([comoTexto_(id), chatId, tipo, monto, comoTexto_(categoria), comoTexto_(mensajeOriginal), new Date()]);
  return id;
}

/** Borra el movimiento solo si pertenece a ese chat. Devuelve true si lo borró. */
function eliminarMovimientoPorId_(id, chatId) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sh = hoja_(HOJA_MOVIMIENTOS);
    const filas = sh.getLastRow() - 1;
    if (filas < 1) return false;
    const valores = sh.getRange(2, 1, filas, 2).getValues();
    for (let i = 0; i < valores.length; i++) {
      if (String(valores[i][0]) === id && String(valores[i][1]) === String(chatId)) {
        sh.deleteRow(i + 2);
        return true;
      }
    }
    return false;
  } finally {
    lock.releaseLock();
  }
}

/** Saldo GLOBAL por categoría (sin filtrar por chat_id), igual que en main.py. */
function obtenerSaldo_(categoria, movs) {
  return movs.reduce((s, m) => {
    if (m.categoria !== categoria) return s;
    if (m.tipo === 'ingreso') return s + m.monto;
    if (m.tipo === 'gasto') return s - m.monto;
    return s;
  }, 0);
}

/** Últimos N movimientos de una categoría, del más reciente al más antiguo. */
function obtenerMovimientosCategoria_(categoria, n, movs) {
  return movs
    .filter((m) => m.categoria === categoria)
    .sort((a, b) => (b.fecha ? b.fecha.getTime() : 0) - (a.fecha ? a.fecha.getTime() : 0))
    .slice(0, n);
}

function enlaceReporte_() {
  const url = prop_('GOOGLE_SHEET_URL');
  return url ? '\n\n[📄 Ver reporte en Google Sheets](' + url + ')' : '';
}

/** Reporte GLOBAL por categorías, ordenado alfabéticamente (sin importar mayúsculas ni tildes). */
function obtenerReporteGeneral_(movs) {
  const saldos = {};
  movs.forEach((m) => {
    if (!saldos[m.categoria]) saldos[m.categoria] = { ingreso: 0, gasto: 0 };
    if (m.tipo === 'ingreso' || m.tipo === 'gasto') saldos[m.categoria][m.tipo] += m.monto;
  });
  const cats = Object.keys(saldos).sort((a, b) => {
    const x = normalizar_(a), y = normalizar_(b);
    return x < y ? -1 : x > y ? 1 : 0;
  });

  let msg = '📊 *Reporte general de categorías*\n─────────────────────────\n';
  cats.forEach((cat) => {
    const saldo = saldos[cat].ingreso - saldos[cat].gasto;
    const signo = saldo >= 0 ? '🟢' : '🔴';
    msg += signo + ' *' + escapeMarkdown_(titulo_(cat || '(sin categoría)')) + ':* S/ ' + dinero_(saldo) + '\n';
  });
  return msg + '─────────────────────────' + enlaceReporte_();
}

// === Categorías ===

/** Lista unificada de categorías (base + personalizadas). Se guarda 10 minutos en caché. */
function cargarCategorias_() {
  const cache = CacheService.getScriptCache();
  const enCache = cache.get('categorias');
  if (enCache) return JSON.parse(enCache);

  const valores = hoja_(HOJA_CATEGORIAS).getDataRange().getValues().slice(1);
  const baseNorm = CATEGORIAS_BASE.map(normalizar_);
  const vistas = {};
  const nuevas = [];
  valores.forEach((r) => {
    const nombre = String(r[0] || '').trim();
    const n = normalizar_(nombre);
    if (nombre && baseNorm.indexOf(n) < 0 && !vistas[n]) {
      vistas[n] = true;
      nuevas.push(nombre);
    }
  });
  const todas = CATEGORIAS_BASE.concat(nuevas);
  cache.put('categorias', JSON.stringify(todas), 600);
  return todas;
}

/** Persiste una nueva categoría. Devuelve [éxito, mensaje]. */
function agregarCategoria_(nombre) {
  const limpio = String(nombre || '').trim();
  if (!limpio) return [false, '❌ El nombre de la categoría no puede estar vacío.'];

  const existente = cargarCategorias_().filter((c) => normalizar_(c) === normalizar_(limpio))[0];
  if (existente) return [false, "⚠️ La categoría *'" + escapeMarkdown_(existente) + "'* ya existe."];

  hoja_(HOJA_CATEGORIAS).appendRow([comoTexto_(limpio.toLowerCase()), new Date()]);
  CacheService.getScriptCache().remove('categorias');
  return [true, "✅ Categoría *'" + escapeMarkdown_(limpio) + "'* creada correctamente."];
}

// === Exportar (mismo formato que GET /exportar de main.py) ===

/** "2026-01-01" o "2026-01-01T23:59:59" en UTC. Devuelve null si no es válida. */
function parsearFechaUtc_(texto) {
  const m = String(texto).trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (!m) return null;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0)));
  return isNaN(d.getTime()) ? null : d;
}

function exportarMovimientos_(desde, hasta) {
  const ini = desde ? parsearFechaUtc_(desde) : new Date(-8.64e15);
  const fin = hasta ? parsearFechaUtc_(hasta) : new Date(8.64e15);
  if (!ini || !fin) return { error: 'Fechas inválidas' };

  return leerMovimientos_()
    .filter((m) => m.fecha && m.fecha >= ini && m.fecha <= fin)
    .map((m) => ({
      chat_id: m.chat_id,
      tipo: m.tipo,
      monto: m.monto,
      categoria: m.categoria,
      mensaje_original: m.mensaje_original,
      fecha: Utilities.formatDate(m.fecha, 'UTC', 'yyyy-MM-dd HH:mm:ss'),
    }));
}
