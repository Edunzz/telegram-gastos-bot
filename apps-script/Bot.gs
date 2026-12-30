/** Webhook de Telegram, endpoint /exportar y lógica del bot (equivalente a main.py). */

// === Webhook: Telegram llama a POST <url /exec>?s=<WEBHOOK_SECRET> ===
function doPost(e) {
  const secreto = prop_('WEBHOOK_SECRET');
  const p = (e && e.parameter) || {};
  if (!secreto || p.s !== secreto) return respuestaOk_();

  let update;
  try {
    update = JSON.parse(e.postData.contents);
  } catch (err) {
    console.error('Update de Telegram con JSON inválido');
    return respuestaOk_();
  }

  // Si Telegram reintenta el mismo update, no se registra dos veces.
  if (yaProcesado_(update.update_id)) return respuestaOk_();

  procesarUpdate_(update);
  return respuestaOk_();
}

/**
 * Respuesta para Telegram. ContentService contesta con un 302 a googleusercontent.com, Telegram
 * lo toma como fallo y reintenta el mismo update sin entregar los siguientes. HtmlService
 * responde 200 directamente.
 */
function respuestaOk_() {
  return HtmlService.createHtmlOutput('ok');
}

/** Marca el update como procesado. Devuelve true si ya se había procesado antes. */
function yaProcesado_(updateId) {
  if (updateId == null) return false;
  const cache = CacheService.getScriptCache();
  const clave = 'upd_' + updateId;
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return false;
  try {
    if (cache.get(clave)) return true;
    cache.put(clave, '1', 21600);
    return false;
  } finally {
    lock.releaseLock();
  }
}

function procesarUpdate_(body) {
  const message = body.message || body.edited_message || body.channel_post;
  if (!message || !message.chat) return;

  const chatId = message.chat.id;
  const text = typeof message.text === 'string' ? message.text.trim() : '';
  if (!text) {
    enviarMensaje_(chatId, 'Solo puedo procesar mensajes de texto por ahora 😊', false);
    return;
  }

  const estado = { etapa: 'inicio' };
  let respuesta;
  try {
    respuesta = armarRespuesta_(chatId, text, estado);
  } catch (e) {
    // Cualquier fallo (OpenAI, Sheets, código) se informa en el chat con su detalle.
    console.error('Error en la etapa ' + estado.etapa + ': ' + describirError_(e).join(' - '));
    respuesta = [formatearError_(estado.etapa, e), false];
  }
  enviarMensaje_(chatId, respuesta[0], respuesta[1]);
}

// === GET: estado del bot y /exportar?clave=...&desde=...&hasta=... ===
function doGet(e) {
  const p = (e && e.parameter) || {};
  const ruta = String((e && e.pathInfo) || '').replace(/^\/+|\/+$/g, '');
  if (ruta === 'exportar' || p.accion === 'exportar') return json_(exportar_(p));
  return json_({
    message: 'Bot activo con Google Sheets y OpenAI ✅',
    model: modeloActivo_(),
    modelos_configurados: modelosOpenAI_(),
  });
}

function exportar_(p) {
  const clave = prop_('EXPORT_PASS');
  if (!clave || p.clave !== clave) return { error: 'No autorizado' };
  return exportarMovimientos_(p.desde, p.hasta);
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// === Lógica del bot ===

function parsearNMovimientos_(texto, porDefecto) {
  const numeros = texto.match(/\b\d+\b/g);
  if (numeros) {
    const n = parseInt(numeros[numeros.length - 1], 10);
    return n > 0 ? n : porDefecto;
  }
  return porDefecto;
}

/** Procesa el texto del usuario y devuelve [mensaje, usarMarkdown]. */
function armarRespuesta_(chatId, text, estado) {
  // Comando /nueva_categoria (antes de pasar a OpenAI)
  const cmd = text.match(/^\/?(nueva_categoria|agregar_categoria)\s*(.*)/i);
  if (cmd) {
    estado.etapa = 'Google Sheets (crear categoría)';
    return [agregarCategoria_(cmd[2].trim())[1], true];
  }

  estado.etapa = 'Google Sheets (leer categorías)';
  const validas = cargarCategorias_();

  estado.etapa = 'OpenAI (modelo ' + modeloActivo_() + ')';
  const resultado = procesarConOpenAI_(text, validas);
  const tipo = resultado.tipo;
  const monto = resultado.monto;
  const categoria = (resultado.categoria || '').trim();
  const esValida = validas.indexOf(categoria) >= 0;

  if (tipo === 'info') {
    const lista = validas.slice().sort((a, b) => (normalizar_(a) < normalizar_(b) ? -1 : 1))
      .map((c) => '  • ' + escapeMarkdown_(c)).join('\n');
    return ['ℹ️ *Opciones disponibles:*\n\n' +
      '💸 Registrar gasto: `gasté 50 en transporte`\n' +
      '💰 Registrar ingreso: `ahorré 20 para salud`\n' +
      '📊 Reporte general: `reporte general`\n' +
      '🗂️ Reporte categoría: `reporte de ropa` o `reporte ropa 10`\n' +
      '➕ Nueva categoría: `/nueva_categoria <nombre>`\n' +
      '🗑️ Eliminar: `eliminar <ID>`\n\n' +
      '📋 *Categorías válidas:*\n' + lista, true];
  }

  if (tipo === 'eliminar') {
    estado.etapa = 'Google Sheets (eliminar movimiento)';
    const m = text.match(/[0-9a-f]{24}/);
    if (!m) return ['❌ No encontré un ID válido en tu mensaje (debe tener 24 caracteres).', true];
    if (eliminarMovimientoPorId_(m[0], chatId)) return ['🗑️ Movimiento con ID `' + m[0] + '` eliminado correctamente.', true];
    return ['❌ No existe un movimiento con ID `' + m[0] + '` en este chat.', true];
  }

  if (tipo === 'reporte') {
    if (!esValida) {
      estado.etapa = 'Google Sheets (reporte general)';
      return [obtenerReporteGeneral_(leerMovimientos_()), true];
    }

    estado.etapa = 'Google Sheets (reporte de categoría)';
    const movs = leerMovimientos_();
    const saldo = obtenerSaldo_(categoria, movs);
    const n = parsearNMovimientos_(text, 5);
    const ultimos = obtenerMovimientosCategoria_(categoria, n, movs);

    let msg = '🗂️ *Categoría: ' + escapeMarkdown_(titulo_(categoria)) + '*\n' +
      '─────────────────────────\n' +
      '💰 *Saldo total:* S/ ' + dinero_(saldo) + '\n' +
      '─────────────────────────\n' +
      '🧾 *Últimos ' + n + ' movimientos:*\n';

    if (ultimos.length) {
      ultimos.forEach((mov) => {
        const fecha = mov.fecha ? Utilities.formatDate(mov.fecha, ZONA_HORARIA, 'dd/MM/yyyy HH:mm') : '—';
        const emoji = mov.tipo === 'ingreso' ? '📥' : '📤';
        let concepto = mov.mensaje_original || '';
        if (concepto.length > 60) concepto = concepto.slice(0, 57) + '...';
        msg += '\n' + emoji + ' *S/ ' + dinero_(mov.monto) + '* — ' + mov.tipo + '\n' +
          '  📅 ' + fecha + '\n' +
          '  📝 _' + escapeMarkdown_(concepto) + '_\n';
      });
    } else {
      msg += '_No hay movimientos registrados._\n';
    }
    return [msg + '─────────────────────────' + enlaceReporte_(), true];
  }

  if ((tipo === 'gasto' || tipo === 'ingreso') && esValida && monto > 0) {
    estado.etapa = 'Google Sheets (guardar movimiento)';
    const id = guardarMovimiento_(chatId, tipo, monto, categoria, text);
    const saldo = obtenerSaldo_(categoria, leerMovimientos_());
    const emoji = tipo === 'gasto' ? '📤' : '📥';
    return [emoji + ' *' + titulo_(tipo) + ' registrado*\n' +
      '─────────────────────────\n' +
      '🗂️ Categoría: *' + escapeMarkdown_(titulo_(categoria)) + '*\n' +
      '💵 Monto: *S/ ' + dinero_(monto) + '*\n' +
      '🆔 ID: `' + id + '`\n' +
      '─────────────────────────\n' +
      '💰 Saldo actual: *S/ ' + dinero_(saldo) + '*' + enlaceReporte_(), true];
  }

  // OpenAI respondió, pero faltan datos: explicar qué se entendió y qué falta.
  const problemas = [];
  if (['gasto', 'ingreso', 'reporte', 'info', 'eliminar'].indexOf(tipo) < 0) problemas.push("tipo desconocido: '" + tipo + "'");
  if (tipo === 'gasto' || tipo === 'ingreso') {
    if (!categoria) problemas.push('no se indicó categoría');
    else if (!esValida) problemas.push("la categoría '" + categoria + "' no existe (créala con /nueva_categoria " + categoria + ')');
    if (monto <= 0) problemas.push('no se encontró un monto mayor a 0');
  }
  return ['⚠️ No pude registrar tu mensaje.\n\n' +
    '🔎 Interpretado: tipo=' + tipo + ', monto=' + monto + ", categoría='" + categoria + "'\n" +
    '❗ Motivo: ' + (problemas.join('; ') || 'datos incompletos') + '\n\n' +
    "Escribe 'info' para ver ejemplos y categorías.", false];
}
