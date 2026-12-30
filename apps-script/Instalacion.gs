/**
 * Instalación y mantenimiento. Se ejecutan desde el editor de Apps Script
 * (elige la función arriba y pulsa "Ejecutar"):
 *
 *   instalar()        crea la base en Sheets, copia los datos de Render y conecta Telegram aquí.
 *   estado()          muestra el webhook, los errores de Telegram y cuántos movimientos hay.
 *   volverARender()   devuelve el webhook a Render (por si algo falla).
 */

function instalar() {
  ['BOT_TOKEN', 'OPENAI_API_KEY', 'EXPORT_PASS'].forEach(propObligatoria_);
  urlWebApp_();

  const me = telegram_('getMe', {});
  if (me.code !== 200 || !me.body || !me.body.ok) throw new Error('Telegram rechazó BOT_TOKEN (HTTP ' + me.code + '). Revisa la propiedad.');

  const ss = prepararBase_();
  if (!prop_('WEBHOOK_SECRET')) {
    props_().setProperty('WEBHOOK_SECRET', Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, ''));
  }

  const mig = migrarDesdeRender_(ss);
  CacheService.getScriptCache().remove('categorias');

  activarWebhook_();

  console.log('✅ Instalado. Bot: @' + me.body.result.username);
  console.log('📄 Base de datos: ' + ss.getUrl());
  console.log(mig.omitido
    ? 'ℹ️ La hoja ya tenía datos: no se volvió a copiar desde Render.'
    : '📦 Copiados desde Render: ' + mig.movimientos + ' movimientos y ' + mig.categorias + ' categorías personalizadas.');
  estado();
}

/** Crea (o completa) la hoja de cálculo que reemplaza a MongoDB. */
function prepararBase_() {
  let ss;
  const id = prop_('SPREADSHEET_ID');
  if (id) {
    ss = SpreadsheetApp.openById(id);
  } else {
    ss = SpreadsheetApp.create('telegram-gastos-bot - datos');
    props_().setProperty('SPREADSHEET_ID', ss.getId());
  }
  ss.setSpreadsheetTimeZone(ZONA_HORARIA);

  const mov = asegurarHoja_(ss, HOJA_MOVIMIENTOS, COLUMNAS_MOVIMIENTOS);
  mov.getRange('D:D').setNumberFormat('0.00');
  mov.getRange('G:G').setNumberFormat('yyyy-mm-dd hh:mm:ss');
  asegurarHoja_(ss, HOJA_CATEGORIAS, COLUMNAS_CATEGORIAS).getRange('B:B').setNumberFormat('yyyy-mm-dd hh:mm:ss');

  // Quita la hoja vacía que trae toda hoja de cálculo nueva.
  ss.getSheets().forEach((sh) => {
    const nombre = sh.getName();
    if (nombre !== HOJA_MOVIMIENTOS && nombre !== HOJA_CATEGORIAS && sh.getLastRow() === 0 && ss.getSheets().length > 2) {
      ss.deleteSheet(sh);
    }
  });
  baseAbierta_ = ss;
  return ss;
}

function asegurarHoja_(ss, nombre, columnas) {
  const sh = ss.getSheetByName(nombre) || ss.insertSheet(nombre);
  if (sh.getLastRow() === 0) {
    sh.appendRow(columnas);
    sh.setFrozenRows(1);
    sh.getRange(1, 1, 1, columnas.length).setFontWeight('bold');
  }
  return sh;
}

/** Copia los movimientos de MongoDB usando el GET /exportar del servicio de Render. */
function migrarDesdeRender_(ss) {
  const sh = ss.getSheetByName(HOJA_MOVIMIENTOS);
  if (sh.getLastRow() > 1) return { omitido: true, movimientos: 0, categorias: 0 };

  const url = RENDER_URL + '/exportar?clave=' + encodeURIComponent(propObligatoria_('EXPORT_PASS'));
  let datos = null;
  let ultimoError = '';
  // El plan gratuito de Render se duerme: el primer intento puede tardar o fallar.
  for (let intento = 1; intento <= 4 && !datos; intento++) {
    let code = 0;
    try {
      const resp = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
      code = resp.getResponseCode();
      const body = leerJson_(resp);
      if (code === 200 && Array.isArray(body)) datos = body;
      else ultimoError = 'HTTP ' + code;
    } catch (e) {
      ultimoError = e.message;
    }
    if (code === 401) throw new Error('Render rechazó EXPORT_PASS (HTTP 401): debe ser la misma clave que tiene Render.');
    if (!datos && intento < 4) Utilities.sleep(15000);
  }
  if (!datos) throw new Error('No se pudo leer /exportar de Render (' + ocultarSecretos_(ultimoError) + '). Vuelve a ejecutar instalar().');

  const filas = datos.map((r) => {
    const fecha = r.fecha ? parsearFechaUtc_(r.fecha) : null;
    return [comoTexto_(nuevoId_()), r.chat_id, String(r.tipo || ''), Number(r.monto) || 0,
      comoTexto_(r.categoria || ''), comoTexto_(r.mensaje_original || ''), fecha || ''];
  });
  if (filas.length) sh.getRange(2, 1, filas.length, COLUMNAS_MOVIMIENTOS.length).setValues(filas);

  // Categorías personalizadas que aparecen en los movimientos.
  const baseNorm = CATEGORIAS_BASE.map(normalizar_);
  const vistas = {};
  const extra = [];
  datos.forEach((r) => {
    const nombre = String(r.categoria || '').trim();
    const n = normalizar_(nombre);
    if (nombre && baseNorm.indexOf(n) < 0 && !vistas[n]) {
      vistas[n] = true;
      extra.push([comoTexto_(nombre.toLowerCase()), new Date()]);
    }
  });
  const hojaCat = ss.getSheetByName(HOJA_CATEGORIAS);
  if (extra.length) hojaCat.getRange(hojaCat.getLastRow() + 1, 1, extra.length, 2).setValues(extra);

  return { omitido: false, movimientos: filas.length, categorias: extra.length };
}

function activarWebhook_() {
  const r = telegram_('setWebhook', {
    url: urlWebApp_() + '?s=' + propObligatoria_('WEBHOOK_SECRET'),
    allowed_updates: ['message', 'edited_message', 'channel_post'],
    drop_pending_updates: false,
    max_connections: 10,
  });
  if (r.code !== 200 || !r.body || !r.body.ok) throw new Error('Telegram rechazó setWebhook: ' + ocultarSecretos_(JSON.stringify(r.body)));
}

/** Diagnóstico: a dónde apunta el webhook, últimos errores y tamaño de la base. */
function estado() {
  const info = telegram_('getWebhookInfo', {}).body || {};
  const w = info.result || {};
  const urlWebhook = String(w.url || '(sin webhook)').replace(/([?&]s=)[^&]+/, '$1***');
  const aqui = String(w.url || '').indexOf(urlWebApp_()) === 0;
  console.log('🔗 Webhook: ' + ocultarSecretos_(urlWebhook) + (aqui ? ' (este proyecto)' : ' (NO apunta a este proyecto)'));
  console.log('📬 Updates pendientes: ' + (w.pending_update_count || 0));
  if (w.last_error_message) {
    console.log('⚠️ Último error de Telegram: ' + w.last_error_message + ' (' + new Date((w.last_error_date || 0) * 1000) + ')');
  }
  if (prop_('SPREADSHEET_ID')) {
    console.log('📄 Movimientos en la base: ' + Math.max(0, hoja_(HOJA_MOVIMIENTOS).getLastRow() - 1) + ' (' + base_().getUrl() + ')');
  }
  console.log('🤖 Modelo de OpenAI: ' + modeloActivo_());
}

/** Plan B: devuelve el webhook a Render tal como estaba (POST /<BOT_TOKEN>). */
function volverARender() {
  const r = telegram_('setWebhook', { url: RENDER_URL + '/' + propObligatoria_('BOT_TOKEN'), drop_pending_updates: false });
  if (r.code !== 200 || !r.body || !r.body.ok) throw new Error('Telegram rechazó setWebhook: ' + ocultarSecretos_(JSON.stringify(r.body)));
  console.log('↩️ El webhook volvió a Render.');
}
