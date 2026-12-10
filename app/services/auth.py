"""用户名 + bcrypt 密码 + HttpOnly Cookie Session；保留 deprecated 历史人员授权查询。"""
from __future__ import annotations

import re
import secrets
import sqlite3
from datetime import timedelta
from typing import Any

import bcrypt

from app.config import SESSION_TTL_SECONDS
from app.services.errors import bad_request
from app.services.util import (
    add_minutes,
    instant_ge,
    instant_le,
    now_iso,
    parse_instant,
    utcnow,
)


def validate_password_policy(password: Any) -> str:
    """统一密码复杂度校验：至少8位、含字母和数字、无空白、UTF-8不超过72字节。"""
    if not isinstance(password, str):
        raise bad_request("密码格式无效")
    try:
        raw = password.encode("utf-8")
    except UnicodeEncodeError:
        raise bad_request("密码编码无效") from None
    if (len(password) < 8 or not raw or len(raw) > 72
            or not re.search(r"[A-Za-z]", password) or not re.search(r"[0-9]", password)
            or any(c.isspace() for c in password)):
        raise bad_request("密码须至少8位，包含字母和数字，不含空白，UTF-8编码不超过72字节")
    return password


def hash_password(password: str) -> str:
    return bcrypt.hashpw(password.encode("utf-8"), bcrypt.gensalt(rounds=10)).decode("ascii")


def verify_password(password: str, hashed: str) -> bool:
    try:
        return bcrypt.checkpw(password.encode("utf-8"), hashed.encode("ascii"))
    except (ValueError, TypeError):
        return False


def create_session(conn: sqlite3.Connection, user_id: int) -> tuple[str, str]:
    token = secrets.token_urlsafe(36)
    now = utcnow()
    expires = add_minutes(now, SESSION_TTL_SECONDS / 60)
    conn.execute(
        "INSERT INTO app_sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
        (token, user_id, now_iso(), expires),
    )
    return token, expires


def revoke_session(conn: sqlite3.Connection, token: str) -> None:
    conn.execute("UPDATE app_sessions SET revoked_at = ? WHERE token = ?", (now_iso(), token))


def revoke_user_sessions(
    conn: sqlite3.Connection,
    user_id: int,
    *,
    except_token: str | None = None,
    at: str | None = None,
) -> int:
    """吊销指定用户的全部活跃会话（可选保留当前会话 token）。调用方负责事务。"""
    ts = at or now_iso()
    if except_token:
        cur = conn.execute(
            "UPDATE app_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL AND token != ?",
            (ts, user_id, except_token),
        )
    else:
        cur = conn.execute(
            "UPDATE app_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
            (ts, user_id),
        )
    return cur.rowcount


def user_by_token(conn: sqlite3.Connection, token: str | None) -> sqlite3.Row | None:
    if not token:
        return None
    now = utcnow()
    row = conn.execute(
        "SELECT u.*, s.token AS session_token, s.expires_at FROM app_sessions s "
        "JOIN users u ON u.id = s.user_id "
        "WHERE s.token = ? AND s.revoked_at IS NULL AND u.active = 1 AND u.deleted_at IS NULL",
        (token,),
    ).fetchone()
    if row is None:
        return None
    expires = parse_instant(row["expires_at"])
    if expires is not None and expires <= now:
        return None
    return row


def login(conn: sqlite3.Connection, employee_no: str, password: str) -> sqlite3.Row | None:
    row = conn.execute(
        "SELECT * FROM users WHERE employee_no = ? AND active = 1 AND deleted_at IS NULL",
        (employee_no.strip(),),
    ).fetchone()
    if row is None:
        # 自助注册统一小写；既有导入账号仍优先精确匹配，不改其大小写语义。
        row = conn.execute(
            "SELECT u.* FROM users u WHERE u.employee_no = ? AND u.active = 1 AND u.deleted_at IS NULL "
            "AND EXISTS (SELECT 1 FROM audit_logs a WHERE a.action='user.register' "
            "AND a.target = 'users:' || u.id)", (employee_no.strip().lower(),)
        ).fetchone()
    if row is None or not verify_password(password, row["password_hash"]):
        return None
    return row


def change_password(
    conn: sqlite3.Connection,
    user: sqlite3.Row,
    current_password: str,
    new_password: str,
    *,
    current_token: str | None = None,
) -> dict:
    """登录用户自助改密：校验原密码与新密码策略，清除 must_change_password 并吊销其他设备会话。"""
    validate_password_policy(new_password)
    # bcrypt 校验与哈希放在写锁之外执行。
    if not verify_password(current_password, user["password_hash"]):
        raise bad_request("当前密码不正确")
    if current_password == new_password:
        raise bad_request("新密码不能与当前密码相同")
    new_hash = hash_password(new_password)
    at = now_iso()
    from app.services import audit
    from app.services.db import write_tx

    with write_tx(conn):
        conn.execute(
            "UPDATE users SET password_hash = ?, must_change_password = 0, updated_at = ? WHERE id = ?",
            (new_hash, at, user["id"]),
        )
        revoked = revoke_user_sessions(conn, int(user["id"]), except_token=current_token, at=at)
        audit.log(
            conn, actor_of(user), "user.change_password", f"users:{user['id']}", at=at,
            after={"must_change_password": 0, "revoked_other_sessions": revoked},
            detail="本人修改密码并清除首次改密标记",
        )
    return {"ok": True, "must_change_password": False, "revoked_other_sessions": revoked}


def authorization_at(conn: sqlite3.Connection, user_id: int, at=None) -> sqlite3.Row | None:
    """Deprecated：供旧 API/历史记录兼容；不作为登录、练习或考试的权限依据。"""
    moment = at or utcnow()
    rows = conn.execute(
        "SELECT a.*, s.name AS specialty_name FROM person_authorizations a "
        "LEFT JOIN specialties s ON s.code = a.specialty_code "
        "WHERE a.user_id = ? AND a.revoked_at IS NULL ORDER BY a.effective_from DESC, a.id DESC",
        (user_id,),
    ).fetchall()
    for row in rows:
        if instant_le(row["effective_from"], moment) and instant_ge(
            row["effective_to"], moment, end_of_day=True
        ):
            return row
    return None


def authorization_dto(row: sqlite3.Row | None) -> dict | None:
    if row is None:
        return None
    return {
        "id": row["id"],
        "person_category": row["person_category"],
        "specialty_code": row["specialty_code"],
        "specialty_name": row["specialty_name"],
        "effective_from": row["effective_from"],
        "effective_to": row["effective_to"],
        "basis_doc": row["basis_doc"],
        "approver": row["approver"],
        "decided_at": row["decided_at"],
        "revoked_at": row["revoked_at"],
    }


def user_dto(conn: sqlite3.Connection, row: sqlite3.Row) -> dict:
    auth = authorization_at(conn, row["id"])
    return {
        "id": row["id"],
        "employee_no": row["employee_no"],
        "name": row["name"],
        "role": row["role"],
        "team": row["team"],
        "active": bool(row["active"]),
        "must_change_password": bool(row["must_change_password"]),
        # Deprecated 历史兼容字段；新界面不依赖，不参与登录/练习/考试鉴权。
        "authorization": authorization_dto(auth),
    }


def actor_of(user: dict | sqlite3.Row) -> str:
    """审计 actor 一律用真实用户名，禁止匿名。"""
    return str(user["employee_no"])
