/** Utilidades de texto, números y errores (equivalentes a las de main.py). */

/** Error de una API HTTP (OpenAI o Telegram) con su código de estado. */
class ErrorHttp extends Error {
  constructor(mensaje, status, code) {
    super(mensaje);
    this.name = 'ErrorHttp';
    this.status = status;
    this.code = code || '';
  }
}

/** Ningún modelo configurado existe o está habilitado para la API key. */
class ModeloNoDisponible extends Error {
  constructor(mensaje) {
    super(mensaje);
    this.name = 'ModeloNoDisponible';
  }
}

function sinDuplicados_(items) {
  const vistos = {};
  return items.filter((x) => (vistos[x] ? false : (vistos[x] = true)));
}

/** Minúsculas y sin tildes, para comparar categorías. */
function normalizar_(texto) {
  return String(texto || '').toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '');
}

/** Escapa _ * ` [ para que el Markdown de Telegram no falle con texto dinámico. */
function escapeMarkdown_(texto) {
  return String(texto == null ? '' : texto).replace(/[_*`\[]/g, (c) => '\\' + c);
}

/** Igual que str.title() de Python: "arreglos casa" -> "Arreglos Casa". */
function titulo_(texto) {
  return String(texto || '').replace(/\p{L}[\p{L}\p{M}]*/gu, (w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase());
}

/** Igual que f"{n:,.2f}" de Python: 1234.5 -> "1,234.50". */
function dinero_(n) {
  const num = Number(n) || 0;
  const partes = Math.abs(num).toFixed(2).split('.');
  return (num < 0 && Math.abs(num) >= 0.005 ? '-' : '') + partes[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',') + '.' + partes[1];
}

/** Evita que tokens, API keys o claves terminen en el chat o en los registros. */
function ocultarSecretos_(texto) {
  let t = String(texto == null ? '' : texto);
  ['BOT_TOKEN', 'OPENAI_API_KEY', 'EXPORT_PASS', 'WEBHOOK_SECRET'].forEach((nombre) => {
    const secreto = prop_(nombre);
    if (secreto && secreto.length >= 4) t = t.split(secreto).join('***');
  });
  t = t.replace(/\b\d{6,}:[A-Za-z0-9_-]{30,}/g, '***');   // token de Telegram
  t = t.replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-***');         // API key de OpenAI
  return t;
}

/** Devuelve [tipo, detalle] legibles de cualquier error, sin secretos. */
function describirError_(e) {
  let tipo = (e && e.name) || 'Error';
  if (e && e.status) tipo += ' (HTTP ' + e.status + ')';
  if (e && e.code) tipo += ' [' + e.code + ']';
  const detalle = (e && (e.message || String(e))) || 'sin detalle';
  return [tipo, ocultarSecretos_(detalle).slice(0, 1500)];
}

function formatearError_(etapa, e) {
  const d = describirError_(e);
  return '⚠️ Ocurrió un error al procesar tu mensaje.\n\n' +
    '📍 Etapa: ' + etapa + '\n' +
    '🧩 Tipo: ' + d[0] + '\n' +
    '📝 Detalle: ' + d[1];
}

/** Lee el JSON de una respuesta de UrlFetchApp sin lanzar si no es JSON. */
function leerJson_(resp) {
  try {
    return JSON.parse(resp.getContentText());
  } catch (e) {
    return null;
  }
}
