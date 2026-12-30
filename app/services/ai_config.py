"""AI 来源配置、密钥加密、开关与次数。

- 密钥用 AES-256-GCM 加密，附加认证数据绑定「归属 + 地址的 scheme://host:port」：
  换地址必须重填密钥，密文挪给别人也解不开。主密钥来自环境变量 EXAM_AI_SECRET_KEY，
  不放 data/（data/ 整体挂载和备份）。接口只回「是否已设置」和末 4 位。
- 开关与次数存 app_settings，无行即默认值：全站模型不开放、不允许用户自带、每人每天 30 次、全站每天 600 次。
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import secrets
import sqlite3
from datetime import timedelta, timezone
from typing import Any
from urllib.parse import urlsplit

from app.config import LOCAL_UTC_OFFSET_HOURS
from app.services import audit
from app.services.ai_providers import LEVELS, PRESET_IDS, PRESETS, protocol
from app.services.db import write_tx
from app.services.errors import ApiError, bad_request, forbidden
from app.services.util import now_iso, utcnow

SETTING_DEFAULTS = {"ai_open_to_users": "0", "ai_allow_own": "0", "ai_per_user_daily": "30", "ai_site_daily": "600"}
SECRET_ENV = "EXAM_AI_SECRET_KEY"
NO_MASTER_KEY = "服务器还没有配置 AI 主密钥（环境变量 EXAM_AI_SECRET_KEY），暂时不能保存密钥"


# ───────────────────────── 开关与次数 ─────────────────────────

def settings(conn: sqlite3.Connection) -> dict[str, Any]:
    stored = {r["key"]: r["value"] for r in conn.execute(
        "SELECT key, value FROM app_settings WHERE key IN (?, ?, ?, ?)", tuple(SETTING_DEFAULTS))}
    v = {**SETTING_DEFAULTS, **stored}
    return {"open_to_users": v["ai_open_to_users"] == "1", "allow_own": v["ai_allow_own"] == "1",
            "per_user_daily": int(v["ai_per_user_daily"]), "site_daily": int(v["ai_site_daily"])}


def update_settings(conn: sqlite3.Connection, actor: str, body: dict[str, Any]) -> dict[str, Any]:
    if body["per_user_daily"] < 0 or body["site_daily"] < 0:
        raise bad_request("次数不能小于 0")
    values = {"ai_open_to_users": "1" if body["open_to_users"] else "0",
              "ai_allow_own": "1" if body["allow_own"] else "0",
              "ai_per_user_daily": str(int(body["per_user_daily"])),
              "ai_site_daily": str(int(body["site_daily"]))}
    at = now_iso()
    with write_tx(conn):
        before = settings(conn)
        for key, value in values.items():
            conn.execute(
                "INSERT INTO app_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, "
                "updated_by = excluded.updated_by", (key, value, at, actor))
        after = settings(conn)
        audit.log(conn, actor, "ai.settings", "app_settings:ai", before=before, after=after, at=at)
    return after


# ───────────────────────── 密钥加密 ─────────────────────────

def _master_key() -> bytes | None:
    raw = os.getenv(SECRET_ENV, "").strip()
    return hashlib.sha256(raw.encode()).digest() if raw else None


def master_key_ready() -> bool:
    return _master_key() is not None


def origin(base_url: str) -> str:
    parts = urlsplit(base_url)
    port = parts.port or (443 if parts.scheme == "https" else 80)
    return f"{parts.scheme}://{(parts.hostname or '').lower()}:{port}"


def _aad(owner: int | None, base_url: str) -> bytes:
    return f"ai|{'site' if owner is None else f'user:{owner}'}|{origin(base_url)}".encode()


def encrypt_key(owner: int | None, base_url: str, api_key: str) -> str:
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    master = _master_key()
    if master is None:
        raise bad_request(NO_MASTER_KEY)
    nonce = secrets.token_bytes(12)
    sealed = AESGCM(master).encrypt(nonce, api_key.encode(), _aad(owner, base_url))
    return base64.b64encode(nonce + sealed).decode()


def decrypt_key(owner: int | None, base_url: str, cipher: str | None) -> str | None:
    if not cipher:
        return None
    from cryptography.exceptions import InvalidTag
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    master = _master_key()
    if master is None:
        raise ApiError(503, "服务器 AI 主密钥未配置，暂时用不了 AI")
    blob = base64.b64decode(cipher)
    try:
        return AESGCM(master).decrypt(blob[:12], blob[12:], _aad(owner, base_url)).decode()
    except InvalidTag:
        raise ApiError(503, "保存的密钥解不开（主密钥换过？），请重新填写密钥") from None


# ───────────────────────── 来源 ─────────────────────────

def _row(conn: sqlite3.Connection, owner: int | None) -> sqlite3.Row | None:
    if owner is None:
        return conn.execute("SELECT * FROM ai_sources WHERE owner_user_id IS NULL").fetchone()
    return conn.execute("SELECT * FROM ai_sources WHERE owner_user_id = ?", (owner,)).fetchone()


def source(conn: sqlite3.Connection, owner: int | None) -> dict[str, Any] | None:
    """内部用：含解密后的密钥。"""
    row = _row(conn, owner)
    if row is None:
        return None
    caps = json.loads(row["capabilities"])
    return {"owner": owner, "provider": row["provider"], "base_url": row["base_url"], "model": row["model"],
            "thinking": row["thinking"], "key_cipher": row["key_cipher"], "key_hint": row["key_hint"],
            "capabilities": caps, "prefer_own": bool(row["prefer_own"])}


def public_view(src: dict[str, Any] | None) -> dict[str, Any] | None:
    if src is None:
        return None
    caps = src["capabilities"]
    return {"provider": src["provider"], "base_url": src["base_url"], "model": src["model"],
            "thinking": src["thinking"], "has_key": bool(src["key_cipher"]), "key_hint": src["key_hint"],
            "thinking_used": caps.get("thinking", {}).get(src["thinking"], {}).get("used"),
            "tools": caps.get("tools"), "tested_at": caps.get("tested_at")}


def normalize_base_url(value: str) -> str:
    url = (value or "").strip().rstrip("/")
    parts = urlsplit(url)
    if parts.scheme not in ("http", "https") or not parts.hostname:
        raise bad_request("地址要以 http:// 或 https:// 开头")
    if parts.username or parts.password or parts.query or parts.fragment:
        raise bad_request("地址里不能带账号密码、问号参数或 #")
    return url


def check_form(body: dict[str, Any]) -> dict[str, Any]:
    provider = body.get("provider")
    if provider not in PRESET_IDS:
        raise bad_request("请选择厂商")
    if body.get("thinking") not in LEVELS:
        raise bad_request("思考档位不对")
    model = (body.get("model") or "").strip()
    if not model or len(model) > 200:
        raise bad_request("请填写模型")
    return {"provider": provider, "base_url": normalize_base_url(body.get("base_url", "")), "model": model,
            "thinking": body["thinking"], "api_key": (body.get("api_key") or "").strip()}


def resolve_key(conn: sqlite3.Connection, owner: int | None, form: dict[str, Any]) -> str | None:
    """表单没填密钥时，只在同一地址下沿用已存的密钥。"""
    if form["api_key"] and "***" not in form["api_key"]:
        return form["api_key"]
    old = source(conn, owner)
    if old and old["key_cipher"] and origin(old["base_url"]) == origin(form["base_url"]):
        return decrypt_key(owner, old["base_url"], old["key_cipher"])
    return None


def save_source(conn: sqlite3.Connection, actor: str, owner: int | None, body: dict[str, Any]) -> dict[str, Any]:
    form = check_form(body)
    at = now_iso()
    with write_tx(conn):
        old = source(conn, owner)
        new_key = bool(form["api_key"]) and "***" not in form["api_key"]
        if new_key:
            cipher, hint = encrypt_key(owner, form["base_url"], form["api_key"]), form["api_key"][-4:]
        elif old and old["key_cipher"] and origin(old["base_url"]) == origin(form["base_url"]):
            cipher, hint = old["key_cipher"], old["key_hint"]
        elif old and old["key_cipher"]:
            raise bad_request("换了地址，请重新填写密钥")
        else:
            cipher, hint = None, None
        same = old and (old["provider"], old["base_url"], old["model"]) == (form["provider"], form["base_url"], form["model"])
        caps = old["capabilities"] if same and not new_key else {}
        if old:
            conn.execute(
                "UPDATE ai_sources SET provider = ?, base_url = ?, model = ?, thinking = ?, key_cipher = ?, key_hint = ?, "
                "capabilities = ?, updated_at = ? WHERE id = (SELECT id FROM ai_sources WHERE owner_user_id IS ?)",
                (form["provider"], form["base_url"], form["model"], form["thinking"], cipher, hint,
                 json.dumps(caps, ensure_ascii=False), at, owner))
        else:
            conn.execute(
                "INSERT INTO ai_sources (owner_user_id, provider, base_url, model, thinking, key_cipher, key_hint, "
                "capabilities, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, '{}', ?)",
                (owner, form["provider"], form["base_url"], form["model"], form["thinking"], cipher, hint, at))
        audit.log(conn, actor, "ai.site" if owner is None else "ai.own", f"ai_sources:{owner or 'site'}",
                  after={"provider": form["provider"], "base_url": form["base_url"], "model": form["model"],
                         "thinking": form["thinking"], "key_changed": new_key}, at=at)
    return public_view(source(conn, owner))


def delete_source(conn: sqlite3.Connection, actor: str, owner: int) -> None:
    with write_tx(conn):
        conn.execute("DELETE FROM ai_sources WHERE owner_user_id = ?", (owner,))
        audit.log(conn, actor, "ai.own_delete", f"ai_sources:{owner}")


def set_prefer(conn: sqlite3.Connection, owner: int, prefer_own: bool) -> None:
    with write_tx(conn):
        conn.execute("UPDATE ai_sources SET prefer_own = ? WHERE owner_user_id = ?", (int(prefer_own), owner))


def save_capabilities(conn: sqlite3.Connection, owner: int | None, src: dict[str, Any], patch: dict[str, Any]) -> None:
    """测试连接或退档后记下能力；来源在此期间被改过就不写。"""
    with write_tx(conn):
        cur = source(conn, owner)
        if cur is None or (cur["provider"], cur["base_url"], cur["model"]) != (src["provider"], src["base_url"], src["model"]):
            return
        caps = cur["capabilities"]
        thinking = {**caps.get("thinking", {}), **patch.pop("thinking", {})}
        caps.update(patch)
        caps["thinking"] = thinking
        conn.execute("UPDATE ai_sources SET capabilities = ? WHERE owner_user_id IS ?",
                     (json.dumps(caps, ensure_ascii=False), owner))


def presets() -> list[dict]:
    return PRESETS


# ───────────────────────── 选用哪个来源 ─────────────────────────

def pick(conn: sqlite3.Connection, user) -> dict[str, Any]:
    """返回本人当前可用的来源与状态。管理员总能用全站来源（便于先自己试用）。"""
    s = settings(conn)
    is_admin = user["role"] == "admin"
    site = source(conn, None)
    own = source(conn, user["id"])
    site_ok = site is not None and (s["open_to_users"] or is_admin)
    own_allowed = s["allow_own"] or is_admin
    own_ok = own is not None and own_allowed
    if own_ok and (own["prefer_own"] or not site_ok):
        active, label = "own", "我的"
    elif site_ok:
        active, label = "site", "全站"
    else:
        active, label = None, None
    chosen = {"own": own, "site": site}.get(active) if active else None
    return {"settings": s, "site_ok": site_ok, "own_ok": own_ok, "own_allowed": own_allowed,
            "has_own": own is not None, "active": active, "source": chosen,
            "label": f"{label} · {provider_name(chosen['provider'])}" if chosen else None,
            "prefer_own": bool(own and own["prefer_own"])}


def provider_name(provider: str) -> str:
    return next((p.get("short", p["name"]) for p in PRESETS if p["id"] == provider), provider)


def is_anthropic(src: dict[str, Any]) -> bool:
    return protocol(src["provider"]) == "anthropic"


# ───────────────────────── 次数 ─────────────────────────

def local_day() -> str:
    return (utcnow().astimezone(timezone(timedelta(hours=LOCAL_UTC_OFFSET_HOURS)))).date().isoformat()


def remaining(conn: sqlite3.Connection, user_id: int, s: dict[str, Any]) -> int:
    day = local_day()
    mine = conn.execute("SELECT requests FROM ai_usage WHERE day = ? AND user_id = ? AND source = 'site'",
                        (day, user_id)).fetchone()
    total = conn.execute("SELECT COALESCE(SUM(requests), 0) FROM ai_usage WHERE day = ? AND source = 'site'",
                         (day,)).fetchone()[0]
    return max(0, min(s["per_user_daily"] - (mine["requests"] if mine else 0), s["site_daily"] - total))


def reserve(conn: sqlite3.Connection, user_id: int, source_kind: str) -> None:
    """发请求前先记一次；全站来源超过每人或全站每日次数时拒绝。"""
    day = local_day()
    with write_tx(conn):
        if source_kind == "site" and remaining(conn, user_id, settings(conn)) <= 0:
            raise ApiError(429, "今天的 AI 提问次数用完了，明天再来")
        conn.execute(
            "INSERT INTO ai_usage (day, user_id, source, requests) VALUES (?, ?, ?, 1) "
            "ON CONFLICT(day, user_id, source) DO UPDATE SET requests = requests + 1", (day, user_id, source_kind))


def settle(conn: sqlite3.Connection, user_id: int, source_kind: str, *, refund: bool, failed: bool,
           input_tokens: int = 0, output_tokens: int = 0) -> None:
    """请求结束后记 token；一个字都没拿到就退回这次次数。"""
    day = local_day()
    with write_tx(conn):
        conn.execute(
            "UPDATE ai_usage SET requests = requests - ?, failures = failures + ?, input_tokens = input_tokens + ?, "
            "output_tokens = output_tokens + ? WHERE day = ? AND user_id = ? AND source = ?",
            (int(refund), int(failed), input_tokens, output_tokens, day, user_id, source_kind))


def usage(conn: sqlite3.Connection, days: int) -> list[dict[str, Any]]:
    since = (utcnow().astimezone(timezone(timedelta(hours=LOCAL_UTC_OFFSET_HOURS))).date()
             - timedelta(days=days - 1)).isoformat()
    return [dict(r) for r in conn.execute(
        "SELECT u.day, u.source, u.requests, u.failures, u.input_tokens, u.output_tokens, "
        "us.employee_no, us.name FROM ai_usage u JOIN users us ON us.id = u.user_id "
        "WHERE u.day >= ? ORDER BY u.day DESC, u.requests DESC", (since,))]


def require_own_allowed(conn: sqlite3.Connection, user) -> None:
    if not (settings(conn)["allow_own"] or user["role"] == "admin"):
        raise forbidden("管理员没有开放自带 AI 来源")
