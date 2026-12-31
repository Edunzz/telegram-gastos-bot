# telegram-gastos-bot en Google Apps Script

Versión del bot **en producción**. Hace lo mismo que `main.py` (registrar gastos e ingresos,
reportes, categorías, eliminar y `/exportar`) y responde rápido porque no tiene que despertar un
servidor. `main.py` en Render queda como respaldo (ver el [README principal](../README.md)).

| Antes (Render) | Ahora (Apps Script) |
|---|---|
| FastAPI en Python | Web app de Apps Script (JavaScript V8) |
| MongoDB Atlas | Hoja de cálculo `telegram-gastos-bot - datos` (hojas `movimientos` y `categorias`) |
| Variables de entorno | Propiedades del script |
| Webhook `POST /<BOT_TOKEN>` | Webhook `POST <url /exec>?s=<WEBHOOK_SECRET>` |
| `GET /exportar?clave=...` | `GET <url /exec>?accion=exportar&clave=...` (mismo JSON) |

MongoDB se reemplaza por Google Sheets porque Apps Script no puede conectarse a MongoDB: no tiene
el driver y MongoDB apagó su Data API (HTTP) el 30/09/2025.

## Archivos

| Archivo | Qué hace |
|---|---|
| `Bot.gs` | `doPost` (webhook), `doGet` (estado y exportar) y la lógica de mensajes |
| `Servicios.gs` | Telegram y OpenAI (Responses API, con modelos de respaldo) |
| `Datos.gs` | Lectura y escritura en la hoja de cálculo |
| `Instalacion.gs` | `instalar()`, `estado()` y `volverARender()` |
| `Config.gs` / `Util.gs` | Constantes, propiedades y utilidades |
| `deploy.mjs` | Sube el código con clasp y mantiene la misma URL |
| `test/bot.test.mjs` | Pruebas en Node con los servicios de Apps Script simulados |

## Puesta en marcha

1. **Subir el código** (una vez creado, la URL no cambia):

   ```bash
   npm i -g @google/clasp
   clasp login --user bot          # con la cuenta de Google dueña del bot
   node apps-script/deploy.mjs --user bot
   ```

   La primera vez crea el proyecto, la implementación pública y `Despliegue.gs` con la URL.
   `.clasp.json`, `deployment.json` y `Despliegue.gs` no se suben al repositorio.

2. **Cargar los secretos** en el editor del proyecto: ⚙️ Configuración del proyecto >
   Propiedades del script > Agregar propiedad.

   | Propiedad | Valor |
   |---|---|
   | `BOT_TOKEN` | token del bot de Telegram |
   | `OPENAI_API_KEY` | API key de OpenAI |
   | `EXPORT_PASS` | la misma clave de `/exportar` que usa Render |
   | `OPENAI_MODEL` | opcional, por defecto `gpt-6-luna` |
   | `OPENAI_FALLBACK_MODELS` | opcional, modelos de respaldo separados por coma |
   | `GOOGLE_SHEET_URL` | opcional, enlace al reporte que aparece en los mensajes |

   `MONGO_URI` ya no se usa. Si pegas el valor con comillas, el bot las quita.

3. **Instalar:** en el editor elige la función `instalar` y pulsa ▶️ Ejecutar. La primera vez Google
   pide permiso para usar Google Sheets y conectarse a servicios externos: "Revisar permisos" >
   tu cuenta > "Configuración avanzada" > "Ir a telegram-gastos-bot" > "Permitir".

   `instalar()`:
   - crea la hoja de cálculo de datos (o reutiliza la de `SPREADSHEET_ID`);
   - copia todos los movimientos desde el `/exportar` de Render (reintenta si Render está dormido)
     y las categorías personalizadas que aparecen en ellos;
   - genera `WEBHOOK_SECRET` y apunta el webhook de Telegram a esta web app.

   Si la hoja ya tiene movimientos, no los vuelve a copiar.

4. **Probar:** escribe `info` al bot. Para revisar el webhook ejecuta `estado()`.

## Operación

- **Actualizar el código:** `node apps-script/deploy.mjs --user bot` (misma URL, versión nueva).
- **Saber quién responde:** ejecuta `estado()`. Muestra a dónde apunta el webhook ("este proyecto"
  o no), los updates pendientes, el último error de Telegram, cuántos movimientos hay y el modelo
  de OpenAI. Cada mensaje procesado aparece en **Ejecuciones** como `doPost`; si un mensaje no
  aparece ahí, no llegó a este proyecto.
- **Dónde están los datos:** en la hoja de cálculo `telegram-gastos-bot - datos` de la cuenta que
  despliega (su ID está en la propiedad `SPREADSHEET_ID`). Cada gasto o ingreso es una fila nueva
  al final de `movimientos`.
- **Volver a Render:** ejecuta `volverARender()`. El webhook vuelve a `POST /<BOT_TOKEN>` de Render.
  Lo registrado en Google Sheets desde la migración no está en MongoDB.
- **Reportes en Sheets:** el JSON de `?accion=exportar` es igual al de Render (mismas claves, mismo
  orden y fechas `yyyy-MM-dd HH:mm:ss` en UTC). En un script que lo consuma solo cambia la URL.
- **Pruebas:** `node apps-script/test/bot.test.mjs`.

## Diferencias con la versión de Render

- Los IDs siguen teniendo 24 caracteres hexadecimales, pero los movimientos copiados desde MongoDB
  reciben IDs nuevos: los IDs de mensajes antiguos ya no sirven para `eliminar`.
- Solo se copian las categorías personalizadas que tienen movimientos. Si alguna no tenía ninguno,
  créala de nuevo con `/nueva_categoria`.
- Las fechas del reporte por categoría se muestran en hora de Lima (antes salían en UTC).
- El webhook responde con `HtmlService` (HTTP 200). Con `ContentService` Apps Script contesta un 302,
  Telegram lo toma como fallo y reintenta el mismo update sin entregar los siguientes. Si aun así
  llega un update repetido, el bot lo ignora (`update_id` en caché por 6 horas).
- `EXPORT_PASS` es obligatoria: sin ella `/exportar` responde `No autorizado` (antes usaba "0000").
