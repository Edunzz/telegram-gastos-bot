/**
 * telegram-gastos-bot en Google Apps Script - configuración.
 *
 * Los secretos NO van en el código: se guardan en
 * Configuración del proyecto > Propiedades del script.
 *
 *   BOT_TOKEN               token del bot de Telegram (obligatorio)
 *   OPENAI_API_KEY          API key de OpenAI (obligatorio)
 *   EXPORT_PASS             clave del endpoint /exportar (obligatorio)
 *   OPENAI_MODEL            modelo principal (opcional, por defecto gpt-6-luna)
 *   OPENAI_FALLBACK_MODELS  modelos de respaldo separados por coma (opcional)
 *   GOOGLE_SHEET_URL        enlace al reporte que se muestra en los mensajes (opcional)
 *
 * instalar() crea solas estas otras propiedades:
 *   SPREADSHEET_ID          hoja de cálculo que reemplaza a MongoDB
 *   WEBHOOK_SECRET          clave que Telegram envía en la URL del webhook
 *   MODELO_ACTIVO           último modelo de OpenAI que respondió bien
 */

// gpt-5-mini fue dado de baja el 11/12/2026. gpt-6-luna es el modelo de texto vigente más barato
// y basta para extraer tipo, monto y categoría. gpt-6.1-terra queda como respaldo.
const MODELOS_POR_DEFECTO = ['gpt-6-luna', 'gpt-6.1-terra'];

const CATEGORIAS_BASE = [
  'salud', 'skincare', 'limpieza', 'alimentacion', 'transporte',
  'salidas', 'ropa', 'plantas', 'arreglos casa', 'vacaciones', 'visita familia', 'festividades',
];

const TELEGRAM_MAX_CHARS = 4096;
const ZONA_HORARIA = 'America/Lima';

// Hoja de cálculo que reemplaza a las colecciones de MongoDB.
const HOJA_MOVIMIENTOS = 'movimientos';
const COLUMNAS_MOVIMIENTOS = ['id', 'chat_id', 'tipo', 'monto', 'categoria', 'mensaje_original', 'fecha'];
const HOJA_CATEGORIAS = 'categorias';
const COLUMNAS_CATEGORIAS = ['nombre', 'fecha'];

// Servicio de Render del que instalar() copia los datos existentes (endpoint /exportar).
const RENDER_URL = 'https://telegram-gastos-bot-q1d5.onrender.com';

function props_() {
  return PropertiesService.getScriptProperties();
}

/** Valor de una propiedad, sin espacios ni comillas alrededor (por si se copió tal cual del .env). */
function prop_(nombre) {
  const v = props_().getProperty(nombre);
  return v == null ? '' : String(v).trim().replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1');
}

function propObligatoria_(nombre) {
  const v = prop_(nombre);
  if (!v) throw new Error('Falta la propiedad del script ' + nombre + ' (Configuración del proyecto > Propiedades del script).');
  return v;
}

/** URL /exec de la web app. deploy.mjs la escribe en Despliegue.gs. */
function urlWebApp_() {
  const url = typeof WEBAPP_URL === 'undefined' ? '' : WEBAPP_URL;
  if (!url) throw new Error('Falta WEBAPP_URL: despliega con node deploy.mjs, que genera Despliegue.gs.');
  return url;
}
