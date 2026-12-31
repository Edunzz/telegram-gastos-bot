# 🤖 telegram-gastos-bot

Bot de Telegram que registra y reporta **gastos e ingresos por categoría**, interpretando mensajes en lenguaje natural mediante **OpenAI**.

El repositorio tiene dos versiones del mismo bot:

| | En producción | Respaldo |
|---|---|---|
| Código | [`apps-script/`](apps-script/README.md) (JavaScript V8) | `main.py` (Python, FastAPI) |
| Dónde corre | Web app de **Google Apps Script** | **Render** |
| Datos | **Google Sheets** (`telegram-gastos-bot - datos`) | **MongoDB Atlas** (`telegram_gastos`) |
| Secretos | Propiedades del script | Variables de entorno |

Telegram entrega los mensajes a un solo webhook, así que solo responde una versión a la vez. Hoy el webhook apunta a Apps Script: responde en segundos porque no tiene que despertar un servidor, como pasaba con el plan gratuito de Render. MongoDB conserva los datos hasta la migración (30/12/2026) y ya no recibe movimientos nuevos.

## ✨ Funcionalidades

- **Registro por lenguaje natural**: escribe "gasté 50 en transporte" o "ahorré 20 para salud" y el bot interpreta tipo, monto y categoría automáticamente.
- **Reporte general**: muestra el saldo de todas las categorías, ordenadas alfabéticamente (insensible a mayúsculas/tildes).
- **Reporte por categoría**: muestra el saldo total de una categoría junto con sus últimos movimientos (5 por defecto, configurable).
- **Categorías personalizadas**: permite crear nuevas categorías desde el propio chat, con validación de duplicados y nombres vacíos.
- **Eliminar movimientos** por ID.
- **Exportar datos** vía endpoint HTTP protegido por clave.
- **Mensajes con formato Markdown**: negritas, emojis y separadores para una lectura clara en Telegram.

## 🗂️ Categorías por defecto

```
salud, skincare, limpieza, alimentacion, transporte, salidas,
ropa, plantas, arreglos casa, vacaciones, visita familia, festividades
```

Se pueden agregar más desde el bot (ver comandos abajo); las nuevas quedan guardadas en la base de datos y aparecen automáticamente en los reportes.

## 💬 Comandos y ejemplos de uso

| Acción | Ejemplo de mensaje |
|---|---|
| Registrar gasto | `gasté 50 en transporte` |
| Registrar ingreso | `ahorré 20 para salud` |
| Reporte general | `reporte general` |
| Reporte de una categoría | `reporte de ropa` |
| Reporte con N movimientos | `reporte ropa 10` |
| Crear categoría | `/nueva_categoria <nombre>` (también `/agregar_categoria <nombre>`) |
| Eliminar movimiento | `eliminar <ID>` |
| Ver ayuda | `Opciones` / `info` |

## 🏗️ Arquitectura

### Flujo de un mensaje

1. Telegram envía el update al webhook.
2. Si el texto coincide con `/nueva_categoria` o `/agregar_categoria`, se crea la categoría directamente (sin pasar por OpenAI).
3. En cualquier otro caso, el texto se envía a OpenAI, que devuelve un JSON con `tipo`, `monto` y `categoria`.
4. Según el `tipo` (`gasto`, `ingreso`, `reporte`, `info`, `eliminar`), el bot ejecuta la acción correspondiente contra la base de datos.
5. El bot responde al usuario vía `sendMessage` de la API de Telegram, con formato Markdown.

Las dos versiones siguen este mismo flujo, con el mismo prompt y los mismos textos de respuesta.

### Datos

Los movimientos tienen los campos `chat_id`, `tipo`, `monto`, `categoria`, `mensaje_original` y `fecha`.

- **Google Sheets** (Apps Script): hoja `movimientos` (con una columna `id` al inicio) y hoja `categorias` (`nombre`, `fecha`).
- **MongoDB** (Render): colecciones `movimientos` y `categorias` en la base `telegram_gastos`.

En las dos, `categorias` guarda solo las creadas por los usuarios; las categorías base están en el código.

### Archivos

- **`apps-script/`**: el bot en Google Apps Script. Su [README](apps-script/README.md) explica cómo subirlo, cargar los secretos y operarlo.
- **`main.py`**: API FastAPI con el webhook de Telegram (`POST /{TOKEN}`), OpenAI y MongoDB.
- **`requirements.txt`**: dependencias de `main.py`.
- **`Spacefile`**: configuración anterior para [Deta Space](https://deta.space/) (`entrypoint = "main:app"`).

## 🚨 Errores

Si algo falla al procesar un mensaje, el bot responde en el mismo chat con el detalle del error en lugar de un aviso genérico:

```
⚠️ Ocurrió un error al procesar tu mensaje.

📍 Etapa: OpenAI (modelo gpt-6-luna)
🧩 Tipo: AuthenticationError (HTTP 401) [invalid_api_key]
📝 Detalle: Incorrect API key provided: ***.
```

- **Etapa** indica dónde falló: OpenAI, la base de datos (guardar, reportes, categorías) u otra.
- Los secretos (token del bot, API key de OpenAI, credenciales de la base) se ocultan con `***`.
- Si OpenAI entiende el mensaje pero faltan datos (monto, categoría inexistente), el bot explica qué interpretó y qué falta.
- El webhook siempre responde 200 a Telegram para que no reintente el mismo mensaje en bucle; el error completo queda en los logs (en Apps Script, en **Ejecuciones**).

## ⚙️ Configuración

| Variable | Apps Script | Render | Descripción |
|---|---|---|---|
| `BOT_TOKEN` | ✅ | ✅ | Token del bot de Telegram. |
| `OPENAI_API_KEY` | ✅ | ✅ | API key de OpenAI. |
| `EXPORT_PASS` | ✅ | ✅ | Clave del endpoint de exportación. En Apps Script es obligatoria; en Render, si falta, vale `0000`. |
| `OPENAI_MODEL` | opcional | opcional | Modelo de OpenAI (default: `gpt-6-luna`, el modelo de texto vigente más barato: USD 0.10 / 0.50 por 1M tokens de entrada / salida). `gpt-5-mini` fue dado de baja el 11/12/2026. |
| `OPENAI_FALLBACK_MODELS` | opcional | opcional | Modelos alternativos separados por coma. Si un modelo ya no existe (404 `model_not_found`), el bot prueba el siguiente; al final siempre prueba `gpt-6-luna` y `gpt-6.1-terra`. |
| `GOOGLE_SHEET_URL` | opcional | opcional | Enlace a una hoja de cálculo mostrado en los reportes. |
| `MONGO_URI` | - | ✅ | Cadena de conexión a MongoDB. |

En Apps Script van en **Configuración del proyecto > Propiedades del script**. `instalar()` agrega además `SPREADSHEET_ID`, `WEBHOOK_SECRET` y `MODELO_ACTIVO`. En Render van en las variables de entorno del servicio, o en un `.env` para correrlo localmente.

## 📤 Endpoints

| Apps Script (`<url /exec>`) | Render | Qué hace |
|---|---|---|
| `GET <url /exec>` | `GET /` | Estado del bot y modelo en uso. |
| `POST <url /exec>?s=<WEBHOOK_SECRET>` | `POST /{TOKEN}` | Webhook que recibe los updates de Telegram. |
| `GET <url /exec>?accion=exportar&clave=...&desde=...&hasta=...` | `GET /exportar?clave=...&desde=...&hasta=...` | Exporta los movimientos en JSON, filtrables por rango de fechas. |

Las dos exportaciones devuelven el mismo JSON (mismas claves, mismo orden y fechas `yyyy-MM-dd HH:mm:ss` en UTC). Un script que las consuma solo necesita cambiar la URL.

## ☁️ Despliegue

### Google Apps Script (en producción)

```bash
node apps-script/deploy.mjs --user <usuario de clasp>
```

Sube el código con clasp y actualiza la misma implementación, así que la URL del webhook no cambia. La puesta en marcha completa (crear el proyecto, secretos, `instalar()` y migración desde Render) está en [apps-script/README.md](apps-script/README.md).

Para confirmar qué versión responde, ejecuta `estado()` en el editor de Apps Script: muestra a dónde apunta el webhook, los updates pendientes y el último error de Telegram. Cada mensaje procesado aparece en **Ejecuciones** como `doPost`.

### Render (respaldo)

El servicio de Render sigue publicado con `main.py`, pero no recibe mensajes mientras el webhook apunte a Apps Script. `main.py` no registra el webhook al arrancar, así que un nuevo despliegue en Render no se lo quita a Apps Script.

Para volver a Render, ejecuta `volverARender()` en el editor de Apps Script. Los movimientos registrados en Google Sheets después de la migración no están en MongoDB.

Para correr `main.py` localmente:

```bash
pip install -r requirements.txt
uvicorn main:app --reload
```

Y apunta el webhook de Telegram a tu URL pública + `/{BOT_TOKEN}` (por ejemplo con [ngrok](https://ngrok.com/)).
