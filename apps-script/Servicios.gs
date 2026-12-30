/** Llamadas a Telegram y a OpenAI con UrlFetchApp. */

// === Telegram ===

/** Llama a un método de la Bot API. Devuelve {code, body}. Nunca registra la URL (lleva el token). */
function telegram_(metodo, payload) {
  const resp = UrlFetchApp.fetch('https://api.telegram.org/bot' + propObligatoria_('BOT_TOKEN') + '/' + metodo, {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify(payload || {}),
    muteHttpExceptions: true,
  });
  return { code: resp.getResponseCode(), body: leerJson_(resp) };
}

/**
 * Envía un mensaje. Si Telegram rechaza el Markdown, lo reenvía como texto plano
 * para que el usuario siempre reciba una respuesta.
 */
function enviarMensaje_(chatId, texto, markdown) {
  let t = String(texto);
  if (t.length > TELEGRAM_MAX_CHARS) t = t.slice(0, TELEGRAM_MAX_CHARS - 3) + '...';

  const payload = { chat_id: chatId, text: t, disable_web_page_preview: true };
  if (markdown !== false) payload.parse_mode = 'Markdown';

  try {
    let r = telegram_('sendMessage', payload);
    if (r.code === 400 && payload.parse_mode) {
      console.warn('Telegram rechazó el Markdown (' + JSON.stringify(r.body) + '). Reenvío como texto plano.');
      delete payload.parse_mode;
      r = telegram_('sendMessage', payload);
    }
    if (r.code !== 200) console.error('Telegram sendMessage falló: ' + r.code + ' ' + JSON.stringify(r.body));
  } catch (e) {
    console.error('No se pudo contactar a Telegram: ' + describirError_(e).join(' - '));
  }
}

// === OpenAI ===

function modelosOpenAI_() {
  const principal = prop_('OPENAI_MODEL') || MODELOS_POR_DEFECTO[0];
  const respaldo = prop_('OPENAI_FALLBACK_MODELS').split(',').map((m) => m.trim()).filter(String);
  return sinDuplicados_([principal].concat(respaldo, MODELOS_POR_DEFECTO));
}

function modeloActivo_() {
  const guardado = prop_('MODELO_ACTIVO');
  const modelos = modelosOpenAI_();
  return modelos.indexOf(guardado) >= 0 ? guardado : modelos[0];
}

/**
 * Llama a la Responses API probando los modelos en orden. Si un modelo fue dado de
 * baja (404 model_not_found) pasa al siguiente y recuerda el que funcionó.
 * Cualquier otro error (API key, cuota, red) se propaga tal cual.
 */
function llamarOpenAI_(prompt) {
  const apiKey = propObligatoria_('OPENAI_API_KEY');
  const activo = modeloActivo_();
  const candidatos = sinDuplicados_([activo].concat(modelosOpenAI_()));
  const fallidos = [];

  for (let i = 0; i < candidatos.length; i++) {
    const modelo = candidatos[i];
    const resp = UrlFetchApp.fetch('https://api.openai.com/v1/responses', {
      method: 'post',
      contentType: 'application/json',
      headers: { Authorization: 'Bearer ' + apiKey },
      payload: JSON.stringify({
        model: modelo,
        input: [
          { role: 'system', content: 'Devuelve únicamente un JSON válido. No agregues texto extra.' },
          { role: 'user', content: prompt },
        ],
      }),
      muteHttpExceptions: true,
    });
    const code = resp.getResponseCode();
    const body = leerJson_(resp) || {};
    const err = body.error || {};

    if (code === 200) {
      if (modelo !== activo) {
        console.warn('Usando el modelo ' + modelo + ' en lugar de ' + activo);
        props_().setProperty('MODELO_ACTIVO', modelo);
      }
      return body;
    }
    if (code === 404 || err.code === 'model_not_found') {
      const detalle = ocultarSecretos_(err.message || 'HTTP ' + code);
      console.warn('Modelo ' + modelo + ' no disponible: ' + detalle);
      fallidos.push(modelo + ' (' + detalle + ')');
      continue;
    }
    throw new ErrorHttp(err.message || resp.getContentText().slice(0, 500) || 'Respuesta vacía de OpenAI', code, err.code || err.type);
  }

  throw new ModeloNoDisponible('Ningún modelo de OpenAI respondió. Probados: ' + fallidos.join('; ') +
    '. Configura OPENAI_MODEL con un modelo vigente.');
}

/** Texto de salida de una respuesta de la Responses API. */
function textoDeRespuesta_(body) {
  if (body.output_text) return String(body.output_text).trim();
  const partes = [];
  (body.output || []).forEach((item) => {
    if (item.type !== 'message') return;
    (item.content || []).forEach((c) => {
      if (c.type === 'output_text' || c.type === 'text') partes.push(c.text || '');
    });
  });
  return partes.join('').trim();
}

/** Interpreta el texto con OpenAI. Lanza una excepción si algo falla. */
function procesarConOpenAI_(textoUsuario, categorias) {
  const content = textoDeRespuesta_(llamarOpenAI_(generarPrompt_(textoUsuario, categorias)));
  const match = content.match(/\{[\s\S]*\}/);
  if (!match) throw new Error('OpenAI no devolvió un JSON. Respuesta: ' + (content.slice(0, 250) || '(vacía)'));

  const data = JSON.parse(match[0]);
  const tipo = data.tipo || 'gasto';
  let monto = Number(data.monto);
  if (!isFinite(monto)) monto = 0;
  if (['reporte', 'info', 'eliminar'].indexOf(tipo) >= 0) monto = 0;

  return {
    tipo: tipo,
    monto: Math.max(0, monto),
    categoria: typeof data.categoria === 'string' ? data.categoria : '',
  };
}

function generarPrompt_(textoUsuario, categorias) {
  return [
    'Eres un asistente que interpreta mensajes financieros enviados por usuarios en lenguaje natural.',
    'A partir del mensaje del usuario, devuelve un JSON con tres claves: "tipo", "monto" y "categoria".',
    '',
    'Reglas:',
    '- "tipo" puede ser uno de los siguientes valores:',
    '    • "gasto": si el mensaje describe un gasto. (Ej: "gasté", "pagué", "compré"). También es el valor por defecto si no se identifica otro tipo o no se da mayor detalle.',
    '    • "ingreso": si el mensaje describe un ingreso, ahorro o cualquier sinónimo de agregar. (Ej: "ahorré", "guardé", "recibí").',
    '    • "reporte": si el mensaje solicita un resumen, reporte o saldo de alguna categoría o general.',
    '    • "info": si el usuario pide ayuda, ejemplos o funcionamiento del bot.',
    '    • "eliminar": si el usuario desea borrar un movimiento por su ID.',
    '- "monto": número positivo extraído del texto. Si el tipo es "reporte", "info" o "eliminar", debe colocarse como 0.',
    '- "categoria": debe ser una de las siguientes (sin tildes ni errores ortográficos): ' + categorias.join(', ') + '.',
    '  Si el texto no menciona una categoría válida o no aplica (como en "info" o "eliminar"), puede ir como cadena vacía "".',
    '',
    'Ejemplo:',
    '{"tipo": "gasto", "monto": 25, "categoria": "transporte"}',
    '',
    'Mensaje del usuario: "' + textoUsuario + '"',
  ].join('\n');
}
