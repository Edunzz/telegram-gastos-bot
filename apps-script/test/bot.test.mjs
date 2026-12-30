/**
 * Pruebas del bot en Node: carga los .gs en un contexto vm con servicios de Apps Script simulados
 * (Properties, Cache, Lock, Spreadsheet, UrlFetch, Utilities, ContentService).
 *
 * Uso: node apps-script/test/bot.test.mjs
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const WEBAPP = 'https://script.google.com/macros/s/AKfyTEST/exec';

// ---------- Sheets simulado ----------
function aCelda(v) {
  if (v instanceof Date) return new Date(v.getTime());
  if (typeof v === 'string') {
    if (v.startsWith("'")) return v.slice(1);
    if (v.startsWith('=')) return { formula: v }; // nunca debe pasar con texto de usuarios
    if (/^[+-]?\d+(\.\d+)?$/.test(v.trim())) return Number(v);
  }
  return v;
}
class Hoja {
  constructor(nombre) { this.nombre = nombre; this.filas = []; }
  getName() { return this.nombre; }
  getLastRow() { return this.filas.length; }
  appendRow(vals) { this.filas.push(vals.map(aCelda)); }
  deleteRow(n) { this.filas.splice(n - 1, 1); }
  setFrozenRows() {}
  getDataRange() {
    const ancho = Math.max(0, ...this.filas.map((f) => f.length));
    return { getValues: () => this.filas.map((f) => Array.from({ length: ancho }, (_, i) => (f[i] === undefined ? '' : f[i]))) };
  }
  getRange(a, col, num, ancho) {
    if (typeof a === 'string') return { setNumberFormat() { return this; }, setFontWeight() { return this; } };
    const self = this;
    return {
      setFontWeight() { return this; },
      setNumberFormat() { return this; },
      getValues() {
        return Array.from({ length: num }, (_, r) => Array.from({ length: ancho }, (_, c) => {
          const v = (self.filas[a - 1 + r] || [])[col - 1 + c];
          return v === undefined ? '' : v;
        }));
      },
      setValues(vals) {
        vals.forEach((fila, r) => {
          const idx = a - 1 + r;
          while (self.filas.length <= idx) self.filas.push([]);
          fila.forEach((v, c) => { self.filas[idx][col - 1 + c] = aCelda(v); });
        });
      },
    };
  }
}
class Libro {
  constructor(nombre) { this.id = 'ss_' + randomUUID().slice(0, 8); this.nombre = nombre; this.hojas = [new Hoja('Hoja 1')]; this.tz = null; }
  getId() { return this.id; }
  getUrl() { return 'https://docs.google.com/spreadsheets/d/' + this.id + '/edit'; }
  getSheetByName(n) { return this.hojas.find((h) => h.nombre === n) || null; }
  getSheets() { return this.hojas.slice(); }
  insertSheet(n) { const h = new Hoja(n); this.hojas.push(h); return h; }
  deleteSheet(h) { this.hojas = this.hojas.filter((x) => x !== h); }
  setSpreadsheetTimeZone(tz) { this.tz = tz; }
}

// ---------- Entorno ----------
function crearEntorno() {
  const props = {};
  const cache = {};
  const libros = {};
  const llamadas = { telegram: [], openai: [], render: 0, sleeps: 0 };
  const logs = [];
  const control = {
    openai: (modelo, texto) => ({ code: 200, body: { output: [{ type: 'message', content: [{ type: 'output_text', text: '{"tipo":"info","monto":0,"categoria":""}' }] }] } }),
    render: () => ({ code: 200, body: [] }),
  };
  const resp = (code, body) => ({ getResponseCode: () => code, getContentText: () => (typeof body === 'string' ? body : JSON.stringify(body)) });

  const fmt = (d, tz, patron) => {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
      timeZone: tz === 'UTC' ? 'UTC' : tz, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    }).formatToParts(d).map((x) => [x.type, x.value]));
    return patron.replace('yyyy', p.year).replace('MM', p.month).replace('dd', p.day)
      .replace('HH', p.hour).replace('mm', p.minute).replace('ss', p.second);
  };

  const ctx = {
    WEBAPP_URL: WEBAPP,
    console: { log: (...a) => logs.push(a.join(' ')), warn: (...a) => logs.push(a.join(' ')), error: (...a) => logs.push(a.join(' ')) },
    PropertiesService: { getScriptProperties: () => ({
      getProperty: (k) => (k in props ? props[k] : null),
      setProperty: (k, v) => { props[k] = String(v); },
    }) },
    CacheService: { getScriptCache: () => ({
      get: (k) => (k in cache ? cache[k] : null),
      put: (k, v) => { cache[k] = v; },
      remove: (k) => { delete cache[k]; },
    }) },
    LockService: { getScriptLock: () => ({ waitLock() {}, tryLock: () => true, releaseLock() {} }) },
    Utilities: { getUuid: () => randomUUID(), sleep: () => { llamadas.sleeps++; }, formatDate: fmt },
    ContentService: {
      MimeType: { JSON: 'JSON' },
      createTextOutput: (s) => ({ contenido: s, mime: null, setMimeType(m) { this.mime = m; return this; } }),
    },
    // El webhook debe responder con HtmlService: ContentService provoca un 302 que Telegram reintenta.
    HtmlService: { createHtmlOutput: (s) => ({ contenido: s, html: true }) },
    SpreadsheetApp: {
      create: (n) => { const l = new Libro(n); libros[l.id] = l; return l; },
      openById: (id) => { if (!libros[id]) throw new Error('no existe ' + id); return libros[id]; },
    },
    UrlFetchApp: { fetch: (url, o = {}) => {
      const payload = o.payload ? JSON.parse(o.payload) : {};
      let m = url.match(/^https:\/\/api\.telegram\.org\/bot([^/]+)\/(\w+)$/);
      if (m) {
        llamadas.telegram.push({ token: m[1], metodo: m[2], payload });
        if (m[2] === 'sendMessage' && payload.parse_mode && /FALLA/.test(payload.text)) return resp(400, { ok: false, description: "can't parse entities" });
        if (m[2] === 'getMe') return resp(200, { ok: true, result: { username: 'gastos_bot' } });
        if (m[2] === 'getWebhookInfo') return resp(200, { ok: true, result: { url: WEBAPP + '?s=' + props.WEBHOOK_SECRET, pending_update_count: 0 } });
        return resp(200, { ok: true, result: true });
      }
      if (url === 'https://api.openai.com/v1/responses') {
        const texto = (payload.input[1].content.match(/Mensaje del usuario: "([\s\S]*)"$/) || [])[1];
        llamadas.openai.push({ modelo: payload.model, auth: o.headers.Authorization, texto, prompt: payload.input[1].content });
        const r = control.openai(payload.model, texto);
        return resp(r.code, r.body);
      }
      if (url.startsWith('https://telegram-gastos-bot-q1d5.onrender.com/exportar?clave=')) {
        llamadas.render++;
        const r = control.render(decodeURIComponent(url.split('clave=')[1]));
        return resp(r.code, r.body);
      }
      throw new Error('URL no simulada: ' + url);
    } },
  };
  vm.createContext(ctx);
  const codigo = readdirSync(DIR).filter((f) => f.endsWith('.gs') && f !== 'Despliegue.gs').sort()
    .map((f) => readFileSync(join(DIR, f), 'utf8')).join('\n;\n');
  vm.runInContext(codigo, ctx, { filename: 'bot.gs' });
  return { ctx, props, cache, libros, llamadas, logs, control };
}

const openaiJson = (obj) => ({ code: 200, body: { output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(obj) }] }] } });

function instalado(datosRender = []) {
  const E = crearEntorno();
  Object.assign(E.props, { BOT_TOKEN: '123456789:AAEXAMPLEexampleEXAMPLEexample12345', OPENAI_API_KEY: 'sk-prueba-1234567890', EXPORT_PASS: 'clave-x' });
  E.control.render = (clave) => (clave === 'clave-x' ? { code: 200, body: datosRender } : { code: 401, body: { error: 'No autorizado' } });
  E.ctx.instalar();
  return E;
}

let n = 0;
function mensaje(E, texto, chatId = 111, updateId) {
  const update = { update_id: updateId == null ? ++n : updateId, message: { chat: { id: chatId }, text: texto } };
  return E.ctx.doPost({ parameter: { s: E.props.WEBHOOK_SECRET }, postData: { contents: JSON.stringify(update) } });
}
const ultimoEnvio = (E) => E.llamadas.telegram.filter((c) => c.metodo === 'sendMessage').at(-1).payload;
const movimientos = (E) => E.libros[E.props.SPREADSHEET_ID].getSheetByName('movimientos').filas;

// ---------- Pruebas ----------
const pruebas = {
  'instalar crea la base, migra desde Render y conecta el webhook'() {
    const E = instalado([
      { chat_id: 111, tipo: 'gasto', monto: 2.5, categoria: 'salidas', mensaje_original: '2.50 a salidas por globos', fecha: '2026-01-01 15:39:43' },
      { chat_id: 111, tipo: 'ingreso', monto: 100, categoria: 'mascotas', mensaje_original: '=1+1 ahorro', fecha: '2026-01-02 10:00:00' },
    ]);
    const libro = E.libros[E.props.SPREADSHEET_ID];
    assert.deepEqual(libro.getSheets().map((h) => h.getName()), ['movimientos', 'categorias']);
    assert.equal(libro.tz, 'America/Lima');
    const filas = movimientos(E);
    assert.equal(filas.length, 3);
    assert.match(filas[1][0], /^[0-9a-f]{24}$/);
    assert.equal(filas[2][5], '=1+1 ahorro', 'el texto que empieza con = queda como texto');
    assert.equal(filas[1][6].toISOString(), '2026-01-01T15:39:43.000Z');
    assert.deepEqual(libro.getSheetByName('categorias').filas.slice(1).map((f) => f[0]), ['mascotas']);
    const wh = E.llamadas.telegram.find((c) => c.metodo === 'setWebhook').payload;
    assert.equal(wh.url, WEBAPP + '?s=' + E.props.WEBHOOK_SECRET);
    assert.match(E.props.WEBHOOK_SECRET, /^[0-9a-f]{64}$/);
    assert.ok(!E.logs.join('\n').includes(E.props.BOT_TOKEN), 'el token no aparece en los registros');

    E.ctx.instalar(); // segunda vez: no duplica datos
    assert.equal(movimientos(E).length, 3);
    assert.equal(E.llamadas.render, 1);
  },

  'Render dormido: reintenta y luego migra'() {
    const E = crearEntorno();
    Object.assign(E.props, { BOT_TOKEN: '1:a', OPENAI_API_KEY: 'k', EXPORT_PASS: 'clave-x' });
    let intentos = 0;
    E.control.render = () => (++intentos < 3 ? { code: 502, body: 'Bad gateway' } : { code: 200, body: [] });
    E.ctx.instalar();
    assert.equal(E.llamadas.render, 3);
    assert.equal(E.llamadas.sleeps, 2);
  },

  'Render con clave errada: no conecta el webhook'() {
    const E = crearEntorno();
    Object.assign(E.props, { BOT_TOKEN: '1:a', OPENAI_API_KEY: 'k', EXPORT_PASS: 'otra' });
    E.control.render = () => ({ code: 401, body: { error: 'No autorizado' } });
    assert.throws(() => E.ctx.instalar(), /EXPORT_PASS/);
    assert.ok(!E.llamadas.telegram.some((c) => c.metodo === 'setWebhook'));
  },

  'registrar un gasto responde con ID y saldo'() {
    const E = instalado([{ chat_id: 111, tipo: 'ingreso', monto: 100, categoria: 'transporte', mensaje_original: 'ahorro', fecha: '2026-01-01 10:00:00' }]);
    E.control.openai = () => openaiJson({ tipo: 'gasto', monto: 25.5, categoria: 'transporte' });
    const r = mensaje(E, 'gasté 25.50 en taxi');
    assert.equal(r.contenido, 'ok');
    assert.equal(r.html, true, 'respuesta con HtmlService (200), no ContentService (302)');
    const env = ultimoEnvio(E);
    assert.equal(env.chat_id, 111);
    assert.equal(env.parse_mode, 'Markdown');
    assert.match(env.text, /📤 \*Gasto registrado\*/);
    assert.match(env.text, /Categoría: \*Transporte\*/);
    assert.match(env.text, /Monto: \*S\/ 25\.50\*/);
    assert.match(env.text, /Saldo actual: \*S\/ 74\.50\*/);
    const id = env.text.match(/ID: `([0-9a-f]{24})`/)[1];
    assert.equal(movimientos(E).at(-1)[0], id);
    assert.equal(movimientos(E).at(-1)[5], 'gasté 25.50 en taxi');
    assert.ok(E.llamadas.openai[0].prompt.includes('salud, skincare, limpieza'));
  },

  'el mismo update_id no se registra dos veces y una clave errada se ignora'() {
    const E = instalado();
    E.control.openai = () => openaiJson({ tipo: 'gasto', monto: 10, categoria: 'ropa' });
    mensaje(E, 'gasté 10 en ropa', 111, 5000);
    mensaje(E, 'gasté 10 en ropa', 111, 5000);
    assert.equal(movimientos(E).length, 2);
    const r = E.ctx.doPost({ parameter: { s: 'mala' }, postData: { contents: JSON.stringify({ update_id: 1, message: { chat: { id: 1 }, text: 'hola' } }) } });
    assert.equal(r.contenido, 'ok');
    assert.equal(r.html, true, 'respuesta con HtmlService (200), no ContentService (302)');
    assert.equal(E.llamadas.openai.length, 1);
  },

  'reporte general y por categoría con N movimientos'() {
    const E = instalado([
      { chat_id: 111, tipo: 'gasto', monto: 1234.5, categoria: 'vacaciones', mensaje_original: 'pasajes', fecha: '2026-03-01 10:00:00' },
      { chat_id: 222, tipo: 'ingreso', monto: 50, categoria: 'alimentacion', mensaje_original: 'ahorro_mercado', fecha: '2026-03-02 10:00:00' },
      { chat_id: 111, tipo: 'gasto', monto: 20, categoria: 'alimentacion', mensaje_original: 'pan', fecha: '2026-03-03 15:30:00' },
      { chat_id: 111, tipo: 'gasto', monto: 5, categoria: 'alimentacion', mensaje_original: 'leche', fecha: '2026-03-04 10:00:00' },
    ]);
    E.control.openai = () => openaiJson({ tipo: 'reporte', monto: 0, categoria: '' });
    mensaje(E, 'reporte general');
    let t = ultimoEnvio(E).text;
    assert.match(t, /🟢 \*Alimentacion:\* S\/ 25\.00/);
    assert.match(t, /🔴 \*Vacaciones:\* S\/ -1,234\.50/);
    assert.ok(t.indexOf('Alimentacion') < t.indexOf('Vacaciones'));

    E.control.openai = () => openaiJson({ tipo: 'reporte', monto: 0, categoria: 'alimentacion' });
    mensaje(E, 'reporte alimentacion 2');
    t = ultimoEnvio(E).text;
    assert.match(t, /Últimos 2 movimientos/);
    assert.ok(t.indexOf('leche') < t.indexOf('pan'), 'del más reciente al más antiguo');
    assert.ok(!t.includes('ahorro'), 'solo 2 movimientos');
    assert.match(t, /03\/03\/2026 10:30/, 'fecha en hora de Lima');
  },

  'eliminar solo borra movimientos del mismo chat'() {
    const E = instalado();
    E.control.openai = () => openaiJson({ tipo: 'gasto', monto: 10, categoria: 'ropa' });
    mensaje(E, 'gasté 10 en ropa', 111);
    const id = movimientos(E).at(-1)[0];
    E.control.openai = () => openaiJson({ tipo: 'eliminar', monto: 0, categoria: '' });
    mensaje(E, 'eliminar ' + id, 999);
    assert.match(ultimoEnvio(E).text, /No existe un movimiento/);
    mensaje(E, 'eliminar ' + id, 111);
    assert.match(ultimoEnvio(E).text, /eliminado correctamente/);
    assert.equal(movimientos(E).length, 1);
  },

  'nueva categoría: crea, rechaza duplicados y queda disponible'() {
    const E = instalado();
    mensaje(E, '/nueva_categoria Mascotas');
    assert.match(ultimoEnvio(E).text, /Categoría \*'Mascotas'\* creada/);
    mensaje(E, '/nueva_categoria mascotás');
    assert.match(ultimoEnvio(E).text, /ya existe/);
    mensaje(E, '/agregar_categoria   ');
    assert.match(ultimoEnvio(E).text, /no puede estar vacío/);
    E.control.openai = () => openaiJson({ tipo: 'gasto', monto: 30, categoria: 'mascotas' });
    mensaje(E, 'gasté 30 en mascotas');
    assert.match(ultimoEnvio(E).text, /Gasto registrado/);
    assert.equal(E.llamadas.openai.length, 1, 'los comandos no pasan por OpenAI');
  },

  'info lista categorías y datos incompletos explican el motivo'() {
    const E = instalado();
    mensaje(E, 'info');
    assert.match(ultimoEnvio(E).text, /Opciones disponibles/);
    assert.match(ultimoEnvio(E).text, /arreglos casa/);
    E.control.openai = () => openaiJson({ tipo: 'gasto', monto: 0, categoria: 'joyas' });
    mensaje(E, 'gasté en joyas');
    const env = ultimoEnvio(E);
    assert.equal(env.parse_mode, undefined);
    assert.match(env.text, /la categoría 'joyas' no existe/);
    assert.match(env.text, /no se encontró un monto mayor a 0/);
  },

  'modelo dado de baja: pasa al siguiente y lo recuerda'() {
    const E = instalado();
    E.control.openai = (modelo) => (modelo === 'gpt-6-luna'
      ? { code: 404, body: { error: { code: 'model_not_found', message: 'The model gpt-6-luna does not exist' } } }
      : openaiJson({ tipo: 'info', monto: 0, categoria: '' }));
    mensaje(E, 'ayuda');
    assert.deepEqual(E.llamadas.openai.map((c) => c.modelo), ['gpt-6-luna', 'gpt-6.1-terra']);
    assert.equal(E.props.MODELO_ACTIVO, 'gpt-6.1-terra');
    mensaje(E, 'ayuda');
    assert.equal(E.llamadas.openai.at(-1).modelo, 'gpt-6.1-terra');
    assert.equal(E.llamadas.openai[0].auth, 'Bearer sk-prueba-1234567890');
  },

  'error de OpenAI llega al chat sin secretos'() {
    const E = instalado();
    E.control.openai = () => ({ code: 401, body: { error: { code: 'invalid_api_key', message: 'Incorrect API key provided: sk-prueba-1234567890' } } });
    mensaje(E, 'gasté 5 en pan');
    const t = ultimoEnvio(E).text;
    assert.match(t, /Etapa: OpenAI \(modelo gpt-6-luna\)/);
    assert.match(t, /HTTP 401/);
    assert.ok(!t.includes('sk-prueba-1234567890'));
  },

  'si Telegram rechaza el Markdown se reenvía como texto plano'() {
    const E = instalado();
    mensaje(E, '/nueva_categoria FALLA_MD');
    const envios = E.llamadas.telegram.filter((c) => c.metodo === 'sendMessage');
    assert.equal(envios.at(-2).payload.parse_mode, 'Markdown');
    assert.equal(envios.at(-1).payload.parse_mode, undefined);
  },

  'mensajes sin texto'() {
    const E = instalado();
    E.ctx.doPost({ parameter: { s: E.props.WEBHOOK_SECRET }, postData: { contents: JSON.stringify({ update_id: 77, message: { chat: { id: 5 }, sticker: {} } }) } });
    assert.match(ultimoEnvio(E).text, /Solo puedo procesar mensajes de texto/);
  },

  'exportar mantiene el formato de Render y filtra por fechas'() {
    const E = instalado([
      { chat_id: 111, tipo: 'gasto', monto: 2.5, categoria: 'salidas', mensaje_original: 'globos', fecha: '2026-01-01 15:39:43' },
      { chat_id: 111, tipo: 'gasto', monto: 9, categoria: 'alimentacion', mensaje_original: '9 soles jugo', fecha: '2026-02-10 08:00:00' },
    ]);
    const leer = (p, pathInfo) => JSON.parse(E.ctx.doGet({ parameter: p, pathInfo }).contenido);
    assert.deepEqual(leer({ clave: 'mala' }, 'exportar'), { error: 'No autorizado' });
    const todo = leer({ clave: 'clave-x' }, 'exportar');
    assert.equal(todo.length, 2);
    assert.deepEqual(Object.keys(todo[0]), ['chat_id', 'tipo', 'monto', 'categoria', 'mensaje_original', 'fecha']);
    assert.deepEqual(todo[0], { chat_id: 111, tipo: 'gasto', monto: 2.5, categoria: 'salidas', mensaje_original: 'globos', fecha: '2026-01-01 15:39:43' });
    const enero = leer({ clave: 'clave-x', desde: '2026-01-01', hasta: '2026-01-31T23:59:59' }, 'exportar');
    assert.equal(enero.length, 1);
    assert.deepEqual(leer({ clave: 'clave-x', desde: 'ayer' }, 'exportar'), { error: 'Fechas inválidas' });
    assert.equal(leer({ accion: 'exportar', clave: 'clave-x' }).length, 2);
    assert.match(leer({}).message, /Bot activo/);
  },
};

let fallidas = 0;
for (const [nombre, fn] of Object.entries(pruebas)) {
  try {
    fn();
    console.log('ok   ' + nombre);
  } catch (e) {
    fallidas++;
    console.log('FAIL ' + nombre + '\n     ' + (e.stack || e).toString().split('\n').slice(0, 4).join('\n     '));
  }
}
console.log(fallidas ? `\n${fallidas} prueba(s) fallaron ❌` : '\nTodas las pruebas pasaron ✅');
process.exit(fallidas ? 1 : 0);
