import os
import json
import logging
import re
import unicodedata
from datetime import datetime

from fastapi import FastAPI, Request, Query
from fastapi.responses import JSONResponse
from fastapi.encoders import jsonable_encoder

from pymongo import MongoClient
from bson import ObjectId
from dateutil import parser
from dotenv import load_dotenv
import certifi
import httpx

import openai
from openai import OpenAI

load_dotenv()
app = FastAPI()

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("bot")
# httpx registra cada URL en nivel INFO y la URL de Telegram lleva el token del bot.
logging.getLogger("httpx").setLevel(logging.WARNING)

# === Variables de entorno ===
TOKEN = os.getenv("BOT_TOKEN")
MONGO_URI = os.getenv("MONGO_URI")
GOOGLE_SHEET_URL = os.getenv("GOOGLE_SHEET_URL")

OPENAI_API_KEY = os.getenv("OPENAI_API_KEY")
# gpt-5-mini fue dado de baja el 11/12/2026. gpt-6-luna es el modelo de texto vigente más barato
# (USD 0.10 / 0.50 por 1M tokens de entrada / salida) y basta para extraer tipo, monto y categoría.
# gpt-6.1-terra (reemplazo oficial de gpt-5-mini, 10 veces más caro) queda como respaldo.
MODELOS_POR_DEFECTO = ["gpt-6-luna", "gpt-6.1-terra"]
OPENAI_MODEL = os.getenv("OPENAI_MODEL") or MODELOS_POR_DEFECTO[0]
OPENAI_FALLBACK_MODELS = [
    m.strip() for m in os.getenv("OPENAI_FALLBACK_MODELS", "").split(",") if m.strip()
]


def _sin_duplicados(items: list) -> list:
    vistos, resultado = set(), []
    for item in items:
        if item not in vistos:
            vistos.add(item)
            resultado.append(item)
    return resultado


# Orden en que se prueban los modelos si alguno ya no existe (404 model_not_found).
MODELOS_OPENAI = _sin_duplicados([OPENAI_MODEL] + OPENAI_FALLBACK_MODELS + MODELOS_POR_DEFECTO)
_modelo_activo = MODELOS_OPENAI[0]

BASE_URL = f"https://api.telegram.org/bot{TOKEN}"
TELEGRAM_MAX_CHARS = 4096

# Cliente OpenAI (una sola vez)
openai_client = OpenAI(api_key=OPENAI_API_KEY) if OPENAI_API_KEY else None


# === Errores ===
class ModeloNoDisponible(Exception):
    """Ninguno de los modelos configurados existe o está habilitado para la API key."""


def _ocultar_secretos(texto: str) -> str:
    """Evita que tokens, API keys o credenciales de MongoDB terminen en el chat."""
    for secreto in (TOKEN, OPENAI_API_KEY, MONGO_URI):
        if secreto:
            texto = texto.replace(secreto, "***")
    texto = re.sub(r"\b\d{6,}:[A-Za-z0-9_-]{30,}", "***", texto)            # token de Telegram
    texto = re.sub(r"sk-[A-Za-z0-9_-]{8,}", "sk-***", texto)                  # API key de OpenAI
    texto = re.sub(r"(mongodb(?:\+srv)?://)[^@\s/]+@", r"\1***@", texto)     # usuario:clave de Mongo
    return texto


def describir_error(e: Exception) -> tuple[str, str]:
    """Devuelve (tipo, detalle) legibles para cualquier excepción, sin secretos."""
    tipo = type(e).__name__
    status = getattr(e, "status_code", None)
    if status:
        tipo += f" (HTTP {status})"

    detalle = None
    body = getattr(e, "body", None)  # errores de la API de OpenAI traen el mensaje aquí
    if isinstance(body, dict):
        detalle = body.get("message")
        if body.get("code"):
            tipo += f" [{body['code']}]"
    if not detalle:
        detalle = str(e) or repr(e)

    return tipo, _ocultar_secretos(detalle)[:1500]


def formatear_error(etapa: str, e: Exception) -> str:
    tipo, detalle = describir_error(e)
    return (
        "⚠️ Ocurrió un error al procesar tu mensaje.\n\n"
        f"📍 Etapa: {etapa}\n"
        f"🧩 Tipo: {tipo}\n"
        f"📝 Detalle: {detalle}"
    )


# === Telegram ===
def enviar_mensaje(chat_id, texto: str, markdown: bool = True) -> None:
    """
    Envía un mensaje a Telegram. Si Telegram rechaza el Markdown, lo reenvía como
    texto plano para que el usuario siempre reciba una respuesta.
    """
    if len(texto) > TELEGRAM_MAX_CHARS:
        texto = texto[: TELEGRAM_MAX_CHARS - 3] + "..."

    payload = {"chat_id": chat_id, "text": texto, "disable_web_page_preview": True}
    if markdown:
        payload["parse_mode"] = "Markdown"

    try:
        r = httpx.post(f"{BASE_URL}/sendMessage", json=payload, timeout=20)
        if r.status_code == 400 and markdown:
            logger.warning("Telegram rechazó el Markdown (%s). Reenvío como texto plano.", r.text)
            payload.pop("parse_mode")
            r = httpx.post(f"{BASE_URL}/sendMessage", json=payload, timeout=20)
        if r.status_code != 200:
            logger.error("Telegram sendMessage falló: %s %s", r.status_code, r.text)
    except httpx.HTTPError:
        logger.exception("❌ No se pudo contactar a Telegram")

# === Categorías base (hardcoded) ===
CATEGORIAS_BASE = [
    "salud", "skincare", "limpieza", "alimentacion", "transporte",
    "salidas", "ropa", "plantas", "arreglos casa", "vacaciones", "visita familia", "festividades"
]

# === MongoDB ===
mongo_client = MongoClient(MONGO_URI, tlsCAFile=certifi.where())
db = mongo_client["telegram_gastos"]
movimientos = db["movimientos"]
col_categorias = db["categorias"]  # colección para categorías personalizadas


def _normalizar(texto: str) -> str:
    """Convierte a minúsculas y elimina tildes para comparaciones insensibles."""
    nfkd = unicodedata.normalize("NFKD", texto.lower())
    return "".join(c for c in nfkd if not unicodedata.combining(c))


def escape_markdown(texto: str) -> str:
    """
    Escapa caracteres especiales de Markdown legacy (_ * ` [) para evitar
    errores 400 'can't parse entities' al insertar texto dinámico (nombres de
    categoría, mensajes originales del usuario, etc.) en mensajes formateados.
    """
    if not isinstance(texto, str):
        texto = str(texto)
    for ch in ("_", "*", "`", "["):
        texto = texto.replace(ch, "\\" + ch)
    return texto


def cargar_categorias() -> list:
    """Devuelve la lista unificada de categorías (base + persistidas en MongoDB)."""
    extras = [doc["nombre"] for doc in col_categorias.find({}, {"_id": 0, "nombre": 1})]
    base_norm = {_normalizar(c) for c in CATEGORIAS_BASE}
    nuevas = [e for e in extras if _normalizar(e) not in base_norm]
    return CATEGORIAS_BASE + nuevas


# Lista dinámica de categorías (se recarga en cada request para reflejar altas)
def get_categorias() -> list:
    return cargar_categorias()


# === Prompt ===
def generar_prompt(texto_usuario: str) -> str:
    categorias_str = ", ".join(get_categorias())
    return f"""
Eres un asistente que interpreta mensajes financieros enviados por usuarios en lenguaje natural.
A partir del mensaje del usuario, devuelve un JSON con tres claves: "tipo", "monto" y "categoria".

Reglas:
- "tipo" puede ser uno de los siguientes valores:
    • "gasto": si el mensaje describe un gasto. (Ej: "gasté", "pagué", "compré"). También es el valor por defecto si no se identifica otro tipo o no se da mayor detalle.
    • "ingreso": si el mensaje describe un ingreso, ahorro o cualquier sinónimo de agregar. (Ej: "ahorré", "guardé", "recibí").
    • "reporte": si el mensaje solicita un resumen, reporte o saldo de alguna categoría o general.
    • "info": si el usuario pide ayuda, ejemplos o funcionamiento del bot.
    • "eliminar": si el usuario desea borrar un movimiento por su ID.
- "monto": número positivo extraído del texto. Si el tipo es "reporte", "info" o "eliminar", debe colocarse como 0.
- "categoria": debe ser una de las siguientes (sin tildes ni errores ortográficos): {categorias_str}.
  Si el texto no menciona una categoría válida o no aplica (como en "info" o "eliminar"), puede ir como cadena vacía "".

Ejemplo:
{{"tipo": "gasto", "monto": 25, "categoria": "transporte"}}

Mensaje del usuario: "{texto_usuario}"
""".strip()


# === OpenAI ===
def _es_modelo_inexistente(e: Exception) -> bool:
    return isinstance(e, openai.NotFoundError) or getattr(e, "code", None) == "model_not_found"


def _llamar_openai(prompt: str):
    """
    Llama a la Responses API probando los modelos en orden. Si un modelo fue dado de
    baja (404 model_not_found) pasa al siguiente y recuerda el que funcionó.
    Cualquier otro error (API key, cuota, red) se propaga tal cual.
    """
    global _modelo_activo
    candidatos = _sin_duplicados([_modelo_activo] + MODELOS_OPENAI)
    fallidos = []

    for modelo in candidatos:
        try:
            resp = openai_client.responses.create(
                model=modelo,
                input=[
                    {"role": "system", "content": "Devuelve únicamente un JSON válido. No agregues texto extra."},
                    {"role": "user", "content": prompt},
                ],
            )
        except openai.APIStatusError as e:
            if not _es_modelo_inexistente(e):
                raise
            _, detalle = describir_error(e)
            logger.warning("⚠️ Modelo %s no disponible: %s", modelo, detalle)
            fallidos.append(f"{modelo} ({detalle})")
            continue

        if modelo != _modelo_activo:
            logger.warning("Usando el modelo %s en lugar de %s", modelo, _modelo_activo)
            _modelo_activo = modelo
        return resp

    raise ModeloNoDisponible(
        "Ningún modelo de OpenAI respondió. Probados: " + "; ".join(fallidos)
        + ". Configura OPENAI_MODEL con un modelo vigente."
    )


def procesar_con_openai(texto_usuario: str) -> dict:
    """Interpreta el texto con OpenAI. Lanza una excepción si algo falla."""
    if not openai_client:
        raise RuntimeError("OPENAI_API_KEY no está configurada en el servidor.")

    resp = _llamar_openai(generar_prompt(texto_usuario))

    content = (getattr(resp, "output_text", "") or "").strip()

    if not content:
        parts = []
        for item in (getattr(resp, "output", []) or []):
            if getattr(item, "type", "") == "message":
                for c in (getattr(item, "content", []) or []):
                    if getattr(c, "type", "") in ("output_text", "text"):
                        parts.append(getattr(c, "text", ""))
        content = "".join(parts).strip()

    match = re.search(r"\{.*\}", content, re.DOTALL)
    if not match:
        raise ValueError(f"OpenAI no devolvió un JSON. Respuesta: {content[:250] or '(vacía)'}")

    data = json.loads(match.group())

    tipo = data.get("tipo", "gasto")
    monto = data.get("monto", 0)
    categoria = data.get("categoria", "")

    if tipo in ("reporte", "info", "eliminar"):
        monto = 0

    if not isinstance(monto, (int, float)):
        try:
            monto = float(monto)
        except Exception:
            monto = 0

    data["tipo"] = tipo
    data["monto"] = max(0, monto)
    data["categoria"] = categoria if isinstance(categoria, str) else ""

    return data


# === Utilidades MongoDB ===
def guardar_movimiento(chat_id, tipo, monto, categoria, mensaje_original):
    doc = {
        "chat_id": chat_id,
        "tipo": tipo,
        "monto": monto,
        "categoria": categoria,
        "mensaje_original": mensaje_original,
        "fecha": datetime.utcnow()
    }
    result = movimientos.insert_one(doc)
    return result.inserted_id


def eliminar_movimiento_por_id(doc_id, chat_id):
    try:
        result = movimientos.delete_one({"_id": ObjectId(doc_id), "chat_id": chat_id})
        return result.deleted_count > 0
    except Exception:
        return False


def obtener_saldo(categoria, chat_id=None):
    """Saldo GLOBAL por categoría (sin filtrar por chat_id)."""
    pipeline = [
        {"$match": {"categoria": categoria}},
        {"$group": {"_id": "$tipo", "total": {"$sum": "$monto"}}}
    ]
    result = list(movimientos.aggregate(pipeline))
    ingresos = sum(r["total"] for r in result if r["_id"] == "ingreso")
    gastos = sum(r["total"] for r in result if r["_id"] == "gasto")
    return ingresos - gastos


def obtener_movimientos_categoria(categoria: str, n: int = 5) -> list:
    """Devuelve los últimos N movimientos de una categoría, del más reciente al más antiguo."""
    docs = list(
        movimientos.find({"categoria": categoria})
        .sort("fecha", -1)
        .limit(n)
    )
    return docs


def obtener_reporte_general(chat_id=None):
    """Reporte GLOBAL por categorías, ordenado alfabéticamente (insensible a mayúsculas/acentos)."""
    pipeline = [
        {"$group": {"_id": {"categoria": "$categoria", "tipo": "$tipo"}, "total": {"$sum": "$monto"}}}
    ]
    result = list(movimientos.aggregate(pipeline))

    saldos = {}
    for r in result:
        cat = r["_id"]["categoria"]
        tipo = r["_id"]["tipo"]
        saldos.setdefault(cat, {"ingreso": 0, "gasto": 0})
        saldos[cat][tipo] += r["total"]

    # Ordenar alfabéticamente ignorando mayúsculas y tildes
    categorias_ordenadas = sorted(saldos.items(), key=lambda x: _normalizar(x[0] or ""))

    mensaje = "📊 *Reporte general de categorías*\n"
    mensaje += "─────────────────────────\n"
    for cat, vals in categorias_ordenadas:
        saldo = vals["ingreso"] - vals["gasto"]
        signo = "🟢" if saldo >= 0 else "🔴"
        nombre = cat if cat else "(sin categoría)"
        mensaje += f"{signo} *{escape_markdown(nombre.title())}:* S/ {saldo:,.2f}\n"
    mensaje += "─────────────────────────"
    if GOOGLE_SHEET_URL:
        mensaje += f"\n\n[📄 Ver reporte en Google Sheets]({GOOGLE_SHEET_URL})"
    return mensaje


def _agregar_categoria(nombre: str) -> tuple[bool, str]:
    """
    Persiste una nueva categoría en MongoDB.
    Devuelve (éxito, mensaje).
    """
    nombre = nombre.strip()
    if not nombre:
        return False, "❌ El nombre de la categoría no puede estar vacío."

    todas = get_categorias()
    norm_nuevo = _normalizar(nombre)
    for cat in todas:
        if _normalizar(cat) == norm_nuevo:
            return False, f"⚠️ La categoría *'{escape_markdown(cat)}'* ya existe."

    col_categorias.insert_one({"nombre": nombre.lower(), "fecha": datetime.utcnow()})
    return True, f"✅ Categoría *'{escape_markdown(nombre)}'* creada correctamente."


def _parsear_n_movimientos(texto: str, default: int = 5) -> int:
    """
    Extrae el número N del texto si el usuario lo especifica (ej. 'ropa 10').
    Devuelve default si no se encuentra o es inválido.
    """
    numeros = re.findall(r"\b(\d+)\b", texto)
    if numeros:
        n = int(numeros[-1])
        return n if n > 0 else default
    return default


# === Rutas ===
@app.get("/")
async def root():
    return {
        "message": "Bot activo con MongoDB y OpenAI ✅",
        "model": _modelo_activo,
        "modelos_configurados": MODELOS_OPENAI,
    }


def _armar_respuesta(chat_id, text: str, estado: dict) -> tuple[str, bool]:
    """Procesa el texto del usuario y devuelve (mensaje, usar_markdown)."""

    # === Comando especial /nueva_categoria (antes de pasar a OpenAI) ===
    cmd_nueva = re.match(r"^/?(nueva_categoria|agregar_categoria)\s*(.*)", text, re.IGNORECASE)
    if cmd_nueva:
        estado["etapa"] = "MongoDB (crear categoría)"
        _, msg = _agregar_categoria(cmd_nueva.group(2).strip())
        return msg, True

    estado["etapa"] = "MongoDB (leer categorías)"
    CATEGORIAS_VALIDAS = get_categorias()

    estado["etapa"] = f"OpenAI (modelo {_modelo_activo})"
    resultado = procesar_con_openai(text)

    tipo = resultado.get("tipo")
    monto = resultado.get("monto", 0)
    categoria = (resultado.get("categoria", "") or "").strip()

    if tipo == "info":
        cats_lista = "\n".join(
            f"  • {escape_markdown(c)}" for c in sorted(CATEGORIAS_VALIDAS, key=_normalizar)
        )
        msg = (
            "ℹ️ *Opciones disponibles:*\n\n"
            "💸 Registrar gasto: `gasté 50 en transporte`\n"
            "💰 Registrar ingreso: `ahorré 20 para salud`\n"
            "📊 Reporte general: `reporte general`\n"
            "🗂️ Reporte categoría: `reporte de ropa` o `reporte ropa 10`\n"
            "➕ Nueva categoría: `/nueva_categoria <nombre>`\n"
            "🗑️ Eliminar: `eliminar <ID>`\n\n"
            f"📋 *Categorías válidas:*\n{cats_lista}"
        )
        return msg, True

    if tipo == "eliminar":
        estado["etapa"] = "MongoDB (eliminar movimiento)"
        match = re.search(r"[0-9a-f]{24}", text)
        if not match:
            return "❌ No encontré un ID válido en tu mensaje (debe tener 24 caracteres).", True
        if eliminar_movimiento_por_id(match.group(), chat_id):
            return f"🗑️ Movimiento con ID `{match.group()}` eliminado correctamente.", True
        return f"❌ No existe un movimiento con ID `{match.group()}` en este chat.", True

    if tipo == "reporte":
        if categoria not in CATEGORIAS_VALIDAS:
            estado["etapa"] = "MongoDB (reporte general)"
            return obtener_reporte_general(chat_id), True

        estado["etapa"] = "MongoDB (reporte de categoría)"
        saldo = obtener_saldo(categoria, chat_id)
        n = _parsear_n_movimientos(text)
        ultimos = obtener_movimientos_categoria(categoria, n)

        msg = (
            f"🗂️ *Categoría: {escape_markdown(categoria.title())}*\n"
            f"─────────────────────────\n"
            f"💰 *Saldo total:* S/ {saldo:,.2f}\n"
            f"─────────────────────────\n"
            f"🧾 *Últimos {n} movimientos:*\n"
        )

        if ultimos:
            for mov in ultimos:
                fecha = mov.get("fecha")
                fecha_str = fecha.strftime("%d/%m/%Y %H:%M") if isinstance(fecha, datetime) else "—"
                tipo_mov = mov.get("tipo", "")
                emoji_tipo = "📥" if tipo_mov == "ingreso" else "📤"
                monto_mov = mov.get("monto", 0)
                concepto = mov.get("mensaje_original", "")
                # Truncar concepto largo
                if len(concepto) > 60:
                    concepto = concepto[:57] + "..."
                msg += (
                    f"\n{emoji_tipo} *S/ {monto_mov:,.2f}* — {tipo_mov}\n"
                    f"  📅 {fecha_str}\n"
                    f"  📝 _{escape_markdown(concepto)}_\n"
                )
        else:
            msg += "_No hay movimientos registrados._\n"

        msg += "─────────────────────────"
        if GOOGLE_SHEET_URL:
            msg += f"\n\n[📄 Ver reporte en Google Sheets]({GOOGLE_SHEET_URL})"
        return msg, True

    if tipo in ["gasto", "ingreso"] and categoria in CATEGORIAS_VALIDAS and monto > 0:
        estado["etapa"] = "MongoDB (guardar movimiento)"
        doc_id = guardar_movimiento(chat_id, tipo, float(monto), categoria, text)
        saldo = obtener_saldo(categoria, chat_id)
        emoji_op = "📤" if tipo == "gasto" else "📥"
        msg = (
            f"{emoji_op} *{tipo.title()} registrado*\n"
            f"─────────────────────────\n"
            f"🗂️ Categoría: *{escape_markdown(categoria.title())}*\n"
            f"💵 Monto: *S/ {float(monto):,.2f}*\n"
            f"🆔 ID: `{doc_id}`\n"
            f"─────────────────────────\n"
            f"💰 Saldo actual: *S/ {saldo:,.2f}*"
        )
        if GOOGLE_SHEET_URL:
            msg += f"\n\n[📄 Ver reporte en Google Sheets]({GOOGLE_SHEET_URL})"
        return msg, True

    # OpenAI respondió, pero faltan datos: explicar qué se entendió y qué falta.
    problemas = []
    if tipo not in ("gasto", "ingreso", "reporte", "info", "eliminar"):
        problemas.append(f"tipo desconocido: '{tipo}'")
    if tipo in ("gasto", "ingreso"):
        if not categoria:
            problemas.append("no se indicó categoría")
        elif categoria not in CATEGORIAS_VALIDAS:
            problemas.append(f"la categoría '{categoria}' no existe (créala con /nueva_categoria {categoria})")
        if monto <= 0:
            problemas.append("no se encontró un monto mayor a 0")
    msg = (
        "⚠️ No pude registrar tu mensaje.\n\n"
        f"🔎 Interpretado: tipo={tipo}, monto={monto}, categoría='{categoria}'\n"
        f"❗ Motivo: {'; '.join(problemas) or 'datos incompletos'}\n\n"
        "Escribe 'info' para ver ejemplos y categorías."
    )
    return msg, False


# === Webhook ===
@app.post(f"/{TOKEN}")
async def telegram_webhook(req: Request):
    try:
        body = await req.json()
    except Exception:
        logger.exception("❌ Update de Telegram con JSON inválido")
        return {"ok": True}

    logger.info(f"Update recibido: {body}")

    message = body.get("message") or body.get("edited_message") or body.get("channel_post")
    if not message:
        logger.info("Update sin 'message'/'edited_message'/'channel_post'. Se ignora.")
        return {"ok": True}

    chat_id = message["chat"]["id"]

    text = message.get("text", "")
    if not isinstance(text, str):
        text = ""
    text = text.strip()

    if not text:
        enviar_mensaje(chat_id, "Solo puedo procesar mensajes de texto por ahora 😊", markdown=False)
        return {"ok": True}

    estado = {"etapa": "inicio"}
    try:
        msg, usar_markdown = _armar_respuesta(chat_id, text, estado)
    except Exception as e:
        # Cualquier fallo (OpenAI, MongoDB, código) se informa en el chat con su detalle.
        # Se responde 200 igual para que Telegram no reintente el mismo update en bucle.
        logger.exception("❌ Error en la etapa %s", estado["etapa"])
        msg, usar_markdown = formatear_error(estado["etapa"], e), False

    enviar_mensaje(chat_id, msg, markdown=usar_markdown)
    return {"ok": True}

# === Exportar ===
@app.get("/exportar")
async def exportar_data(clave: str = Query(...), desde: str = None, hasta: str = None):
    if clave != os.getenv("EXPORT_PASS", "0000"):
        return JSONResponse(status_code=401, content={"error": "No autorizado"})

    query = {}
    if desde or hasta:
        try:
            desde_dt = parser.parse(desde) if desde else datetime.min
            hasta_dt = parser.parse(hasta) if hasta else datetime.max
            query["fecha"] = {"$gte": desde_dt, "$lte": hasta_dt}
        except Exception:
            return JSONResponse(status_code=400, content={"error": "Fechas inválidas"})

    docs = list(movimientos.find(query, {"_id": 0}))
    for doc in docs:
        if isinstance(doc.get("fecha"), datetime):
            doc["fecha"] = doc["fecha"].strftime("%Y-%m-%d %H:%M:%S")

    return JSONResponse(content=jsonable_encoder(docs))
