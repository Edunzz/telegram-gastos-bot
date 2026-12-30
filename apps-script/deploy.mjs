/**
 * deploy.mjs - Sube el bot a Google Apps Script con clasp, sin cambiar la URL de la web app.
 *
 * La primera vez crea el proyecto (.clasp.json) y una implementación pública, guarda su id en
 * deployment.json y genera Despliegue.gs con la URL /exec. Las siguientes veces sube los cambios
 * y actualiza la misma implementación a una versión nueva.
 *
 * Uso:   node deploy.mjs [--user <nombre de clasp>]
 * Antes: npm i -g @google/clasp  y  clasp login [--user <nombre>] con la cuenta de Google del bot.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Ruta real (en Windows, con la letra de unidad en mayúscula): clasp rechaza rutas que no coinciden.
const ROOT = realpathSync.native(dirname(fileURLToPath(import.meta.url)));
const isWindows = process.platform === 'win32';
const env = { ...process.env };
if (isWindows && env.APPDATA) env.PATH = `${join(env.APPDATA, 'npm')};${env.PATH || env.Path || ''}`;

const i = process.argv.indexOf('--user');
const user = i > 0 ? process.argv[i + 1] : env.CLASP_USER || '';
const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');

function clasp(args) {
  const full = [...(user ? ['--user', user] : []), ...args];
  const out = isWindows
    ? execFileSync('cmd.exe', ['/d', '/s', '/c', 'clasp', ...full], { cwd: ROOT, encoding: 'utf8', env })
    : execFileSync('clasp', full, { cwd: ROOT, encoding: 'utf8', env });
  return out.trim();
}

const manifest = join(ROOT, 'appsscript.json');
const depFile = join(ROOT, 'deployment.json');
const urlFile = join(ROOT, 'Despliegue.gs');
const execUrl = (id) => `https://script.google.com/macros/s/${id}/exec`;
const writeUrl = (url) => writeFileSync(urlFile,
  `// Generado por deploy.mjs: URL pública de la web app. No lo edites ni lo subas al repositorio.\nconst WEBAPP_URL = '${url}';\n`);

if (!existsSync(join(ROOT, '.clasp.json'))) {
  const original = readFileSync(manifest, 'utf8');
  console.log(clasp(['create-script', '--type', 'standalone', '--title', 'telegram-gastos-bot', '--rootDir', '.']));
  writeFileSync(manifest, original); // create-script puede reemplazar el manifiesto
}

let { deploymentId } = existsSync(depFile) ? JSON.parse(readFileSync(depFile, 'utf8')) : {};
writeUrl(deploymentId ? execUrl(deploymentId) : '');
console.log(clasp(['push', '-f']));

if (!deploymentId) {
  const out = clasp(['create-deployment', '-d', `bot ${stamp}`]);
  console.log(out);
  deploymentId = (/Deployed (\S+)/.exec(out) || [])[1];
  if (!deploymentId) throw new Error(`No se pudo leer el id de la implementación:\n${out}`);
  writeFileSync(depFile, `${JSON.stringify({ deploymentId }, null, 2)}\n`);
  writeUrl(execUrl(deploymentId));
  console.log(clasp(['push', '-f']));
}

console.log(clasp(['update-deployment', deploymentId, '-d', `bot ${stamp}`]));
console.log(`\n🤖 Web app: ${execUrl(deploymentId)}`);
console.log('Siguiente paso: en el editor de Apps Script ejecuta instalar() (ver apps-script/README.md).');
