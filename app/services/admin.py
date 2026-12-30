"""管理员服务：用户/授权/版本/模板/场次/人工阅卷/审计，全部写 audit_logs。"""
from __future__ import annotations

import csv
import io
import json
import re
import secrets
import sqlite3
from typing import Any

from app.models import BATCH_STATUSES, PERSON_CATEGORIES, ROLES, TEMPLATE_STATUSES
from app.rules.paper import read_snapshot
from app.services import audit, banks, cache
from app.services.auth import (
    actor_of,
    authorization_at,
    authorization_dto,
    hash_password,
    revoke_user_sessions as _revoke_sessions,
    validate_password_policy,
)
from app.services.db import write_tx
from app.services.errors import bad_request, conflict, forbidden, not_found
from app.services.exam import recompute_score
from app.services.util import add_minutes, fmt_num, instant_ge, instant_le, json_dumps, now_iso, utcnow

TEMP_PASSWORD_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789"
_USERNAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{1,63}$")


def _new_temp_password() -> str:
    # 确保同时包含大小写字母和数字，满足密码策略。
    while True:
        pwd = "".join(secrets.choice(TEMP_PASSWORD_CHARS) for _ in range(12))
        if any(c.isalpha() for c in pwd) and any(c.isdigit() for c in pwd):
            return pwd


def _row(conn: sqlite3.Connection, table: str, key: int) -> sqlite3.Row:
    row = conn.execute(f"SELECT * FROM {table} WHERE id = ?", (key,)).fetchone()
    if row is None:
        raise not_found(f"{table} #{key} 不存在")
    return row


def _loads(value: Any, default: Any) -> Any:
    if value is None:
        return default
    if isinstance(value, (list, dict)):
        return value
    try:
        return json.loads(value)
    except (TypeError, ValueError):
        return default


def _format_user(u: sqlite3.Row, auth_row: sqlite3.Row | None, active_sessions: int = 0,
                 last_login_at: str | None = None) -> dict[str, Any]:
    return {
        "id": u["id"],
        "employee_no": u["employee_no"],
        "name": u["name"],
        "team": u["team"] or "",
        "role": u["role"],
        "active": bool(u["active"]),
        "must_change_password": bool(u["must_change_password"]),
        "created_at": u["created_at"],
        "updated_at": u["updated_at"],
        "deleted_at": u["deleted_at"],
        "deleted_by": u["deleted_by"],
        "active_sessions": active_sessions,
        "last_login_at": last_login_at,
        "authorization": authorization_dto(auth_row),
    }


def _user_payload(conn: sqlite3.Connection, user_id: int) -> dict[str, Any]:
    u = _row(conn, "users", user_id)
    now = now_iso()
    sess = conn.execute(
        "SELECT COUNT(*) FROM app_sessions WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?",
        (user_id, now),
    ).fetchone()[0]
    return _format_user(u, authorization_at(conn, user_id), int(sess))


def _ensure_not_last_admin(conn: sqlite3.Connection, target: sqlite3.Row) -> None:
    if target["role"] != "admin" or not target["active"] or target["deleted_at"] is not None:
        return
    remaining = conn.execute(
        "SELECT COUNT(*) FROM users WHERE role = 'admin' AND active = 1 AND deleted_at IS NULL AND id != ?",
        (target["id"],),
    ).fetchone()[0]
    if remaining == 0:
        raise conflict("系统中至少需要保留一名正常状态的管理员")


def _bulk_authorizations(conn: sqlite3.Connection, user_ids: list[int]) -> dict[int, sqlite3.Row]:
    if not user_ids:
        return {}
    moment = utcnow()
    marks = ",".join("?" for _ in user_ids)
    rows = conn.execute(
        "SELECT a.*, s.name AS specialty_name FROM person_authorizations a "
        "LEFT JOIN specialties s ON s.code = a.specialty_code "
        f"WHERE a.user_id IN ({marks}) AND a.revoked_at IS NULL "
        "ORDER BY a.user_id, a.effective_from DESC, a.id DESC",
        user_ids,
    ).fetchall()
    out: dict[int, sqlite3.Row] = {}
    for row in rows:
        uid = int(row["user_id"])
        if uid in out:
            continue
        if instant_le(row["effective_from"], moment) and instant_ge(row["effective_to"], moment, end_of_day=True):
            out[uid] = row
    return out


def _bulk_session_counts(conn: sqlite3.Connection, user_ids: list[int]) -> dict[int, int]:
    if not user_ids:
        return {}
    marks = ",".join("?" for _ in user_ids)
    now = now_iso()
    return {
        int(r["user_id"]): int(r["n"])
        for r in conn.execute(
            f"SELECT user_id, COUNT(*) AS n FROM app_sessions "
            f"WHERE user_id IN ({marks}) AND revoked_at IS NULL AND expires_at > ? GROUP BY user_id",
            (*user_ids, now),
        )
    }


def _bulk_last_logins(conn: sqlite3.Connection, user_ids: list[int]) -> dict[int, str]:
    if not user_ids:
        return {}
    marks = ",".join("?" for _ in user_ids)
    return {
        int(r["user_id"]): r["at"]
        for r in conn.execute(
            f"SELECT user_id, MAX(created_at) AS at FROM app_sessions WHERE user_id IN ({marks}) GROUP BY user_id",
            user_ids,
        )
    }


def _login_records_since(conn: sqlite3.Connection) -> str | None:
    """登录记录（会话表）从哪天开始有；更早建的账号没有会话不代表从没登录。"""
    return conn.execute("SELECT MIN(created_at) FROM app_sessions").fetchone()[0]


def _login_filter(where: str, params: list[Any], login: str, since: str | None) -> tuple[str, list[Any]]:
    # 没有会话：记录开始后建的账号算从没登录；更早的账号只知道记录开始以来没登录过。
    start = since or now_iso()
    last = "(SELECT MAX(s.created_at) FROM app_sessions s WHERE s.user_id = users.id)"
    if login == "never":
        clause, extra = f"{last} IS NULL AND created_at >= ?", [start]
    else:
        cutoff = add_minutes(utcnow(), -30 * 24 * 60)
        clause, extra = f"COALESCE({last}, CASE WHEN created_at < ? THEN ? END) < ?", [start, start, cutoff]
    return (f"{where} AND {clause}" if where else f" WHERE {clause}"), [*params, *extra]


def _user_filter_where(
    *,
    q: str | None = None,
    role: str | None = None,
    status: str | None = None,
    team: str | None = None,
) -> tuple[str, list[Any]]:
    clauses: list[str] = []
    params: list[Any] = []
    if status == "deleted":
        clauses.append("deleted_at IS NOT NULL")
    elif status == "active":
        clauses.append("deleted_at IS NULL AND active = 1")
    elif status == "inactive":
        clauses.append("deleted_at IS NULL AND active = 0")
    elif status == "all":
        pass
    else:
        # 默认隐藏已软删除用户，展示正常与停用账号
        clauses.append("deleted_at IS NULL")
    if role:
        if role not in ROLES:
            raise bad_request(f"role 只能是 {ROLES}")
        clauses.append("role = ?")
        params.append(role)
    if team is not None and team != "":
        clauses.append("team = ?")
        params.append(team)
    if q and q.strip():
        like = f"%{q.strip()}%"
        clauses.append("(employee_no LIKE ? OR name LIKE ? OR COALESCE(team, '') LIKE ?)")
        params.extend([like, like, like])
    where = (" WHERE " + " AND ".join(clauses)) if clauses else ""
    return where, params


def import_users(conn: sqlite3.Connection, actor: str, content: bytes) -> dict[str, Any]:
    try:
        text = content.decode("utf-8-sig")
    except UnicodeDecodeError:
        raise bad_request("CSV 必须是 UTF-8 编码")
    reader = csv.DictReader(io.StringIO(text))
    required = {"employee_no", "name"}
    if not reader.fieldnames or not required.issubset({f.strip() for f in reader.fieldnames if f}):
        raise bad_request("CSV 表头至少包含 employee_no,name（可选 team,role,initial_password）")
    created = updated = 0
    errors: list[dict[str, Any]] = []
    rows: list[tuple[int, dict[str, str]]] = []
    for line, raw in enumerate(reader, start=2):
        item = {str(k).strip(): (str(v).strip() if v is not None else "") for k, v in raw.items() if k}
        no, name = item.get("employee_no", ""), item.get("name", "")
        if not no or not name:
            errors.append({"line": line, "message": "employee_no / name 不能为空"})
            continue
        role = item.get("role") or "examinee"
        if role not in ROLES:
            errors.append({"line": line, "message": f"role 只能是 {ROLES}"})
            continue
        rows.append((line, {"employee_no": no, "name": name, "team": item.get("team", ""),
                            "role": role, "initial_password": item.get("initial_password", "")}))

    # 预先在写锁外读取已有账号并完成 bcrypt 哈希，避免导入大名单长时间占住全局写锁。
    existing_map = {
        r["employee_no"]: dict(r)
        for r in conn.execute("SELECT id, employee_no, password_hash, must_change_password, deleted_at FROM users")
    }
    prepared: list[tuple[int, dict[str, Any]]] = []
    for line, item in rows:
        ex = existing_map.get(item["employee_no"])
        if ex is not None and ex["deleted_at"] is not None:
            errors.append({"line": line, "message": "该用户名已软删除，请先在用户管理中恢复后再更新"})
            continue
        if ex is None and not item["initial_password"]:
            errors.append({"line": line, "message": "新用户缺少 initial_password"})
            continue
        pwd_hash = hash_password(item["initial_password"]) if item["initial_password"] else ex["password_hash"]
        prepared.append((line, {**item, "pwd_hash": pwd_hash}))

    at = now_iso()
    with write_tx(conn):
        for line, item in prepared:
            existing = conn.execute("SELECT * FROM users WHERE employee_no = ?", (item["employee_no"],)).fetchone()
            if existing is not None and existing["deleted_at"] is not None:
                errors.append({"line": line, "message": "该用户名已软删除，请先恢复后再更新"})
                continue
            if existing is None:
                if not item["initial_password"]:
                    errors.append({"line": line, "message": "新用户缺少 initial_password"})
                    continue
                conn.execute(
                    "INSERT INTO users (employee_no, name, password_hash, role, team, active, "
                    "must_change_password, created_at) VALUES (?, ?, ?, ?, ?, 1, 1, ?)",
                    (item["employee_no"], item["name"], item["pwd_hash"], item["role"], item["team"], at),
                )
                created += 1
            else:
                conn.execute(
                    "UPDATE users SET name = ?, team = ?, role = ?, password_hash = ?, must_change_password = ?, "
                    "updated_at = ? WHERE id = ?",
                    (item["name"], item["team"], item["role"], item["pwd_hash"],
                     1 if item["initial_password"] else existing["must_change_password"], at, existing["id"]),
                )
                if item["initial_password"]:
                    _revoke_sessions(conn, int(existing["id"]), at=at)
                updated += 1
        audit.log(conn, actor, "user.import", "users:csv", at=at,
                  after={"created": created, "updated": updated, "errors": len(errors)},
                  detail="CSV 批量导入用户名唯一账号")
    return {"created": created, "updated": updated, "errors": errors}


def list_users_page(
    conn: sqlite3.Connection,
    *,
    q: str | None = None,
    role: str | None = None,
    status: str | None = None,
    team: str | None = None,
    login: str | None = None,
    page: int = 1,
    page_size: int = 200,
) -> dict[str, Any]:
    """零 N+1 查询：支持多维筛选、分页、全局统计与班组下拉项。"""
    where, params = _user_filter_where(q=q, role=role, status=status, team=team)
    since = _login_records_since(conn)
    if login:
        where, params = _login_filter(where, params, login, since)
    total = int(conn.execute("SELECT COUNT(*) FROM users" + where, params).fetchone()[0])
    page = max(1, int(page))
    page_size = max(1, min(500, int(page_size)))
    offset = (page - 1) * page_size
    rows = conn.execute(
        "SELECT * FROM users" + where + " ORDER BY id LIMIT ? OFFSET ?",
        (*params, page_size, offset),
    ).fetchall()
    user_ids = [int(r["id"]) for r in rows]
    auth_map = _bulk_authorizations(conn, user_ids)
    sess_map = _bulk_session_counts(conn, user_ids)
    login_map = _bulk_last_logins(conn, user_ids)
    users = [_format_user(r, auth_map.get(int(r["id"])), sess_map.get(int(r["id"]), 0), login_map.get(int(r["id"])))
             for r in rows]

    stat_row = conn.execute(
        "SELECT "
        "SUM(CASE WHEN deleted_at IS NULL THEN 1 ELSE 0 END) AS total, "
        "SUM(CASE WHEN deleted_at IS NULL AND active = 1 THEN 1 ELSE 0 END) AS active, "
        "SUM(CASE WHEN deleted_at IS NULL AND active = 0 THEN 1 ELSE 0 END) AS inactive, "
        "SUM(CASE WHEN deleted_at IS NULL AND role = 'admin' THEN 1 ELSE 0 END) AS admins, "
        "SUM(CASE WHEN deleted_at IS NOT NULL THEN 1 ELSE 0 END) AS deleted "
        "FROM users"
    ).fetchone()
    teams = [
        r[0]
        for r in conn.execute(
            "SELECT DISTINCT team FROM users WHERE deleted_at IS NULL AND team IS NOT NULL AND team != '' ORDER BY team"
        )
    ]
    return {
        "users": users,
        "total": total,
        "page": page,
        "page_size": page_size,
        "stats": {
            "total": int(stat_row["total"] or 0),
            "active": int(stat_row["active"] or 0),
            "inactive": int(stat_row["inactive"] or 0),
            "admins": int(stat_row["admins"] or 0),
            "deleted": int(stat_row["deleted"] or 0),
        },
        "teams": teams,
        "login_records_since": since,
    }


def list_users(conn: sqlite3.Connection, q: str | None = None) -> list[dict[str, Any]]:
    return list_users_page(conn, q=q, page=1, page_size=500)["users"]


def create_user(conn: sqlite3.Connection, actor: str, body: Any) -> dict[str, Any]:
    employee_no = (getattr(body, "employee_no", None) or "").strip()
    name = (getattr(body, "name", None) or "").strip()
    team = (getattr(body, "team", None) or "").strip()
    role = (getattr(body, "role", None) or "examinee").strip()
    raw_password = getattr(body, "password", None)
    if not employee_no or not _USERNAME_RE.fullmatch(employee_no):
        raise bad_request("用户名须为 2–64 位字母、数字、下划线、点或短横线，以字母或数字开头")
    if not name or len(name) > 64:
        raise bad_request("姓名不能为空且不超过 64 字")
    if len(team) > 64:
        raise bad_request("单位/班组不超过 64 字")
    if role not in ROLES:
        raise bad_request(f"role 只能是 {ROLES}")

    generated_temp: str | None = None
    if raw_password is not None and str(raw_password).strip() != "":
        password = validate_password_policy(str(raw_password))
    else:
        generated_temp = _new_temp_password()
        password = generated_temp

    # bcrypt 哈希放在写锁外执行
    pwd_hash = hash_password(password)
    at = now_iso()
    with write_tx(conn):
        if conn.execute("SELECT 1 FROM users WHERE employee_no = ? COLLATE NOCASE", (employee_no,)).fetchone():
            raise conflict("用户名已存在（含已停用或已软删除账号）")
        cur = conn.execute(
            "INSERT INTO users (employee_no, name, password_hash, role, team, active, must_change_password, created_at) "
            "VALUES (?, ?, ?, ?, ?, 1, 1, ?)",
            (employee_no, name, pwd_hash, role, team, at),
        )
        uid = int(cur.lastrowid)
        audit.log(
            conn, actor, "user.create", f"users:{uid}", at=at,
            after={"employee_no": employee_no, "name": name, "team": team, "role": role},
            detail="管理员手动创建账号（初始需改密）",
        )
    payload = _user_payload(conn, uid)
    if generated_temp is not None:
        payload["temp_password"] = generated_temp
    return payload


def update_user(
    conn: sqlite3.Connection,
    actor: str,
    user_id: int,
    *,
    actor_user_id: int | None = None,
    active: bool | None = None,
    name: str | None = None,
    team: str | None = None,
    role: str | None = None,
) -> dict[str, Any]:
    if active is None and name is None and team is None and role is None:
        raise bad_request("请至少提供一个需要修改的字段")
    at = now_iso()
    with write_tx(conn):
        before = _row(conn, "users", user_id)
        if before["deleted_at"] is not None:
            raise conflict("该用户已软删除，请先恢复后再编辑")

        new_name = before["name"] if name is None else name.strip()
        if not new_name or len(new_name) > 64:
            raise bad_request("姓名不能为空且不超过 64 字")
        new_team = before["team"] if team is None else team.strip()
        if new_team and len(new_team) > 64:
            raise bad_request("单位/班组不超过 64 字")
        new_role = before["role"] if role is None else role.strip()
        if new_role not in ROLES:
            raise bad_request(f"role 只能是 {ROLES}")
        new_active = int(before["active"]) if active is None else int(bool(active))

        is_self = actor_user_id is not None and int(actor_user_id) == int(user_id)
        if is_self and new_active == 0:
            raise conflict("不能停用当前登录的管理员账号")
        if is_self and new_role != before["role"]:
            raise conflict("不能修改当前登录账号的角色")
        if (new_active == 0 or new_role != "admin") and before["role"] == "admin" and before["active"]:
            _ensure_not_last_admin(conn, before)

        conn.execute(
            "UPDATE users SET name = ?, team = ?, role = ?, active = ?, updated_at = ? WHERE id = ?",
            (new_name, new_team, new_role, new_active, at, user_id),
        )
        revoked = 0
        # 停用或角色变更时立即吊销全部会话，防止旧会话越权续用
        if (before["active"] and new_active == 0) or (before["role"] != new_role):
            revoked = _revoke_sessions(conn, user_id, at=at)

        action = "user.active" if (name is None and team is None and role is None and active is not None) else "user.update"
        audit.log(
            conn, actor, action, f"users:{user_id}", at=at,
            before={"name": before["name"], "team": before["team"], "role": before["role"], "active": before["active"]},
            after={"name": new_name, "team": new_team, "role": new_role, "active": new_active, "revoked_sessions": revoked},
        )
    return _user_payload(conn, user_id)


def reset_password(conn: sqlite3.Connection, actor: str, user_id: int) -> dict[str, Any]:
    temp = _new_temp_password()
    # bcrypt 计算移出写锁
    pwd_hash = hash_password(temp)
    at = now_iso()
    with write_tx(conn):
        before = _row(conn, "users", user_id)
        if before["deleted_at"] is not None:
            raise conflict("该用户已软删除，无法重置密码")
        conn.execute(
            "UPDATE users SET password_hash = ?, must_change_password = 1, updated_at = ? WHERE id = ?",
            (pwd_hash, at, user_id),
        )
        revoked = _revoke_sessions(conn, user_id, at=at)
        audit.log(conn, actor, "user.reset_password", f"users:{user_id}", at=at,
                  before={"employee_no": before["employee_no"]},
                  after={"must_change_password": 1, "revoked_sessions": revoked},
                  detail="临时密码仅本次返回，不落明文，同时吊销已有会话")
    return {"id": user_id, "temp_password": temp, "revoked_sessions": revoked}


def set_user_active(
    conn: sqlite3.Connection,
    actor: str,
    user_id: int,
    active: Any,
    *,
    actor_user_id: int | None = None,
) -> dict[str, Any]:
    return update_user(conn, actor, user_id, actor_user_id=actor_user_id, active=bool(active))


def soft_delete_user(
    conn: sqlite3.Connection,
    actor: str,
    user_id: int,
    *,
    actor_user_id: int | None = None,
) -> dict[str, Any]:
    at = now_iso()
    with write_tx(conn):
        before = _row(conn, "users", user_id)
        if before["deleted_at"] is not None:
            raise conflict("该用户已处于软删除状态")
        if actor_user_id is not None and int(actor_user_id) == int(user_id):
            raise conflict("不能删除当前登录的管理员账号")
        _ensure_not_last_admin(conn, before)
        conn.execute(
            "UPDATE users SET active = 0, deleted_at = ?, deleted_by = ?, updated_at = ? WHERE id = ?",
            (at, actor, at, user_id),
        )
        revoked = _revoke_sessions(conn, user_id, at=at)
        audit.log(
            conn, actor, "user.soft_delete", f"users:{user_id}", at=at,
            before={"employee_no": before["employee_no"], "active": before["active"], "deleted_at": None},
            after={"active": 0, "deleted_at": at, "revoked_sessions": revoked},
            detail="软删除账号：隐藏并禁止登录，完整保留历史成绩、练习与审计记录",
        )
    return _user_payload(conn, user_id)


def restore_user(conn: sqlite3.Connection, actor: str, user_id: int) -> dict[str, Any]:
    at = now_iso()
    with write_tx(conn):
        before = _row(conn, "users", user_id)
        if before["deleted_at"] is None:
            raise conflict("该用户未被软删除")
        conn.execute(
            "UPDATE users SET active = 1, deleted_at = NULL, deleted_by = NULL, updated_at = ? WHERE id = ?",
            (at, user_id),
        )
        audit.log(
            conn, actor, "user.restore", f"users:{user_id}", at=at,
            before={"employee_no": before["employee_no"], "deleted_at": before["deleted_at"]},
            after={"active": 1, "deleted_at": None},
            detail="恢复已软删除账号",
        )
    return _user_payload(conn, user_id)


def user_detail(conn: sqlite3.Connection, user_id: int) -> dict[str, Any]:
    """查看单个用户的学习概况、考试统计与当前活跃会话（绝不下发完整 token）。"""
    user = _user_payload(conn, user_id)
    practice = conn.execute(
        "SELECT COUNT(*) AS total_answers, COUNT(DISTINCT stable_id) AS unique_questions, "
        "MAX(answered_at) AS last_practice_at FROM practice_records WHERE user_id = ?",
        (user_id,),
    ).fetchone()
    acc_row = conn.execute(
        "SELECT SUM(CASE WHEN is_correct IS NOT NULL THEN 1 ELSE 0 END) AS graded, "
        "SUM(CASE WHEN is_correct = 1 THEN 1 ELSE 0 END) AS right_cnt "
        "FROM (SELECT is_correct, MAX(id) FROM practice_records WHERE user_id = ? GROUP BY stable_id)",
        (user_id,),
    ).fetchone()
    graded = int(acc_row["graded"] or 0)
    right_cnt = int(acc_row["right_cnt"] or 0)
    wrong_count = int(conn.execute("SELECT COUNT(*) FROM wrong_book WHERE user_id = ?", (user_id,)).fetchone()[0])

    exams = conn.execute(
        "SELECT COUNT(*) AS total_attempts, "
        "SUM(CASE WHEN status IN ('submitted', 'graded') THEN 1 ELSE 0 END) AS finished, "
        "SUM(CASE WHEN passed = 1 THEN 1 ELSE 0 END) AS passed_count, "
        "MAX(started_at) AS last_exam_at "
        "FROM attempts WHERE user_id = ?",
        (user_id,),
    ).fetchone()
    recent_exams = [
        dict(r)
        for r in conn.execute(
            "SELECT a.id, a.exam_mode, a.status, a.score, a.passed, a.started_at, a.submitted_at, "
            "p.total_score, t.name AS template_name "
            "FROM attempts a JOIN papers p ON p.id = a.paper_id "
            "JOIN paper_templates t ON t.id = p.template_id "
            "WHERE a.user_id = ? ORDER BY a.started_at DESC, a.id DESC LIMIT 5",
            (user_id,),
        )
    ]
    profile = conn.execute(
        "SELECT p.person_category, p.specialty_code, COALESCE(s.name, '') AS specialty_name, p.updated_at, "
        "NULL AS role, NULL AS subject_names_json "
        "FROM user_study_profiles p LEFT JOIN specialties s ON s.code = p.specialty_code "
        "WHERE p.user_id = ? UNION ALL "
        "SELECT NULL, NULL, NULL, updated_at, role, subject_names_json FROM user_outsourcing_profiles "
        "WHERE user_id = ? AND active = 1 ORDER BY updated_at DESC, role DESC LIMIT 1",
        (user_id, user_id),
    ).fetchone()
    study_profile = dict(profile) if profile else None
    if study_profile:
        role = study_profile.pop("role")
        names = study_profile.pop("subject_names_json")
        if role:
            study_profile["outsourcing"] = {"role": role, "subject_names": json.loads(names)}

    now = now_iso()
    sessions = [
        {
            "token_hint": r["token"][:8] + "…",
            "created_at": r["created_at"],
            "expires_at": r["expires_at"],
        }
        for r in conn.execute(
            "SELECT token, created_at, expires_at FROM app_sessions "
            "WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at DESC",
            (user_id, now),
        )
    ]
    return {
        "user": user,
        "study_profile": study_profile,
        "stats": {
            "total_answers": int(practice["total_answers"] or 0),
            "unique_questions": int(practice["unique_questions"] or 0),
            "accuracy": round(100 * right_cnt / graded) if graded else None,
            "wrong_book": wrong_count,
            "last_practice_at": practice["last_practice_at"],
            "total_attempts": int(exams["total_attempts"] or 0),
            "finished_attempts": int(exams["finished"] or 0),
            "passed_attempts": int(exams["passed_count"] or 0),
            "last_exam_at": exams["last_exam_at"],
        },
        "recent_exams": recent_exams,
        "sessions": sessions,
    }


def force_logout_user(
    conn: sqlite3.Connection,
    actor: str,
    user_id: int,
    *,
    actor_user_id: int | None = None,
    current_token: str | None = None,
) -> dict[str, Any]:
    at = now_iso()
    with write_tx(conn):
        target = _row(conn, "users", user_id)
        keep_token = current_token if (actor_user_id is not None and int(actor_user_id) == int(user_id)) else None
        revoked = _revoke_sessions(conn, user_id, except_token=keep_token, at=at)
        audit.log(
            conn, actor, "user.revoke_sessions", f"users:{user_id}", at=at,
            after={"employee_no": target["employee_no"], "revoked_sessions": revoked},
            detail="管理员强制下线用户会话",
        )
    return {"id": user_id, "revoked_sessions": revoked}


def export_users_csv(
    conn: sqlite3.Connection,
    actor: str,
    *,
    q: str | None = None,
    role: str | None = None,
    status: str | None = None,
    team: str | None = None,
    login: str | None = None,
) -> bytes:
    where, params = _user_filter_where(q=q, role=role, status=status, team=team)
    if login:
        where, params = _login_filter(where, params, login, _login_records_since(conn))
    rows = conn.execute(
        "SELECT employee_no, name, team, role, active, must_change_password, created_at, updated_at, deleted_at "
        "FROM users" + where + " ORDER BY id",
        params,
    ).fetchall()
    buf = io.StringIO(newline="")
    writer = csv.writer(buf)
    writer.writerow(["用户名", "姓名", "单位/班组", "角色", "状态", "需修改密码", "创建时间", "更新时间", "删除时间"])
    for r in rows:
        st = "已删除" if r["deleted_at"] else ("正常" if r["active"] else "停用")
        writer.writerow([
            r["employee_no"],
            r["name"],
            r["team"] or "",
            "管理员" if r["role"] == "admin" else "考生",
            st,
            "是" if r["must_change_password"] else "否",
            r["created_at"] or "",
            r["updated_at"] or "",
            r["deleted_at"] or "",
        ])
    with write_tx(conn):
        audit.log(
            conn, actor, "user.export", "users:csv",
            after={"count": len(rows), "q": q, "role": role, "status": status, "team": team},
            detail="管理员导出用户清单（不含密码哈希）",
        )
    return ("\ufeff" + buf.getvalue()).encode("utf-8")


def list_authorizations(conn: sqlite3.Connection, user_id: int) -> list[dict[str, Any]]:
    _row(conn, "users", user_id)
    return [dict(r) for r in conn.execute(
        "SELECT a.*, s.name AS specialty_name FROM person_authorizations a "
        "LEFT JOIN specialties s ON s.code = a.specialty_code "
        "WHERE a.user_id = ? ORDER BY a.effective_from DESC, a.id DESC", (user_id,)
    ).fetchall()]


def create_authorization(conn: sqlite3.Connection, actor: str, body: Any) -> dict[str, Any]:
    user_id = int(getattr(body, "user_id", 0) or 0)
    person = getattr(body, "person_category", None)
    basis = (getattr(body, "basis_doc", None) or "").strip()
    approver = (getattr(body, "approver", None) or "").strip()
    effective_from = (getattr(body, "effective_from", None) or "").strip()
    effective_to = getattr(body, "effective_to", None) or None
    specialty_code = getattr(body, "specialty_code", None) or None
    if not user_id or person not in PERSON_CATEGORIES:
        raise bad_request("user_id / person_category 不合法")
    if not basis or not approver or not effective_from:
        raise bad_request("授权必须填写依据文号(basis_doc)、审批人(approver)、生效期(effective_from)")
    if effective_to and str(effective_to) < effective_from:
        raise bad_request("effective_to 不能早于 effective_from")
    if specialty_code:
        if conn.execute("SELECT 1 FROM specialties WHERE code = ?", (specialty_code,)).fetchone() is None:
            raise bad_request("specialty_code 不存在")
    at = now_iso()
    # 时间衔接：旧授权截断到新授权生效日前一天，而不是撤销（历史授权仍可回溯）
    from datetime import date, timedelta
    try:
        cutoff = (date.fromisoformat(effective_from[:10]) - timedelta(days=1)).isoformat()
    except ValueError:
        raise bad_request("effective_from 必须是 YYYY-MM-DD 或 ISO 时间")
    with write_tx(conn):
        _row(conn, "users", user_id)
        previous = [dict(r) for r in conn.execute(
            "SELECT * FROM person_authorizations WHERE user_id = ? AND revoked_at IS NULL "
            "AND effective_from <= ? AND (effective_to IS NULL OR effective_to >= ?)",
            (user_id, effective_from, effective_from),
        ).fetchall()]
        if previous:
            conn.execute(
                "UPDATE person_authorizations SET effective_to = ? "
                "WHERE user_id = ? AND revoked_at IS NULL AND effective_from <= ? "
                "AND (effective_to IS NULL OR effective_to >= ?)",
                (cutoff, user_id, effective_from, effective_from),
            )
        cur = conn.execute(
            "INSERT INTO person_authorizations (user_id, person_category, specialty_code, effective_from, "
            "effective_to, basis_doc, approver, decided_at, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (user_id, person, specialty_code, effective_from, effective_to, basis, approver, at,
             getattr(body, "note", None)),
        )
        auth_id = int(cur.lastrowid)
        conn.execute("UPDATE users SET current_authorization_id = ?, updated_at = ? WHERE id = ?",
                     (auth_id, at, user_id))
        audit.log(conn, actor, "authorization.create", f"person_authorizations:{auth_id}", at=at,
                  before={"truncated": previous, "cutoff": cutoff},
                  after={"user_id": user_id, "person_category": person, "specialty_code": specialty_code,
                         "effective_from": effective_from, "effective_to": effective_to,
                         "basis_doc": basis, "approver": approver},
                  detail="改授权不改写历史成绩：attempts 已冻结人员类别/专业")
    return dict(_row(conn, "person_authorizations", auth_id))


def revoke_authorization(conn: sqlite3.Connection, actor: str, auth_id: int) -> dict[str, Any]:
    at = now_iso()
    with write_tx(conn):
        before = dict(_row(conn, "person_authorizations", auth_id))
        if before["revoked_at"]:
            raise conflict("该授权已撤销")
        conn.execute(
            "UPDATE person_authorizations SET revoked_at = ?, revoked_by = ? WHERE id = ?",
            (at, actor, auth_id),
        )
        audit.log(conn, actor, "authorization.revoke", f"person_authorizations:{auth_id}", at=at,
                  before={"revoked_at": None}, after={"revoked_at": at})
    return dict(_row(conn, "person_authorizations", auth_id))


def publish_bank(conn: sqlite3.Connection, actor: str, bank_id: int) -> dict[str, Any]:
    at = now_iso()
    with write_tx(conn):
        before = dict(_row(conn, "bank_versions", bank_id))
        others = [dict(r) for r in conn.execute(
            "SELECT id, code, status FROM bank_versions WHERE status = 'active' AND id != ?", (bank_id,)
        ).fetchall()]
        conn.execute("UPDATE bank_versions SET status = 'archived' WHERE status = 'active' AND id != ?", (bank_id,))
        conn.execute(
            "UPDATE bank_versions SET status = 'active', published_by = ? WHERE id = ?", (actor, bank_id)
        )
        audit.log(conn, actor, "bank.publish", f"bank_versions:{bank_id}", at=at,
                  before={"status": before["status"], "other_active": others},
                  after={"status": "active", "published_by": actor},
                  detail="历史 attempt 按锁卷快照判分，不随版本发布变化")
    cache.invalidate()
    return dict(_row(conn, "bank_versions", bank_id))


def list_templates(conn: sqlite3.Connection) -> list[dict[str, Any]]:
    return [dict(r) for r in conn.execute("SELECT * FROM paper_templates WHERE substr(code,1,14) != '__system_free_' ORDER BY id").fetchall()]


def set_template_status(conn: sqlite3.Connection, actor: str, template_id: int, status: str) -> dict[str, Any]:
    if status not in TEMPLATE_STATUSES:
        raise bad_request(f"status 只能是 {TEMPLATE_STATUSES}")
    at = now_iso()
    with write_tx(conn):
        before = dict(_row(conn, "paper_templates", template_id))
        if before["code"].startswith("__system_free_"):
            raise forbidden("自由组卷记录不能作为管理模板启用")
        conn.execute("UPDATE paper_templates SET status = ?, updated_at = ? WHERE id = ?",
                     (status, at, template_id))
        audit.log(conn, actor, "template.status", f"paper_templates:{template_id}", at=at,
                  before={"status": before["status"]}, after={"status": status},
                  detail="只影响新开考；已开考试卷按锁卷快照继续")
    cache.invalidate()
    return dict(_row(conn, "paper_templates", template_id))


def list_batches(conn: sqlite3.Connection) -> list[dict[str, Any]]:
    rows = conn.execute(
        "SELECT b.*, t.name AS template_name, t.code AS template_code, bv.code AS bank_version_code "
        "FROM exam_batches b JOIN paper_templates t ON t.id = b.template_id "
        "JOIN bank_versions bv ON bv.id = b.bank_version_id ORDER BY b.id"
    ).fetchall()
    out = []
    for r in rows:
        d = dict(r)
        d["examinee_count"] = len(_loads(r["examinee_list"], []) or [])
        out.append(d)
    return out


def create_batch(conn: sqlite3.Connection, actor: str, body: Any) -> dict[str, Any]:
    code = (getattr(body, "code", None) or "").strip()
    template_id = int(getattr(body, "template_id", 0) or 0)
    bank_version_id = int(getattr(body, "bank_version_id", 0) or 0)
    start_at = getattr(body, "start_at", None)
    end_at = getattr(body, "end_at", None)
    max_attempts = int(getattr(body, "max_attempts", 1) or 1)
    allow_retake = int(bool(getattr(body, "allow_retake", False)))
    names = getattr(body, "examinee_list", None) or []
    status = getattr(body, "status", None) or "draft"
    if not code or not template_id or not bank_version_id:
        raise bad_request("code / template_id / bank_version_id 必填")
    if status not in BATCH_STATUSES:
        raise bad_request(f"status 只能是 {BATCH_STATUSES}")
    if max_attempts < 1:
        raise bad_request("max_attempts 至少为 1")
    if start_at and end_at and str(end_at) <= str(start_at):
        raise bad_request("end_at 必须晚于 start_at")
    if names and not isinstance(names, list):
        raise bad_request("examinee_list 必须是用户名数组")
    at = now_iso()
    with write_tx(conn):
        _row(conn, "paper_templates", template_id)
        _row(conn, "bank_versions", bank_version_id)
        cur = conn.execute(
            "INSERT INTO exam_batches (code, name, template_id, bank_version_id, start_at, end_at, "
            "max_attempts, allow_retake, examinee_list, status, created_by, created_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (code, getattr(body, "name", None) or code, template_id, bank_version_id, start_at, end_at,
             max_attempts, allow_retake, json_dumps(names), status, actor, at),
        )
        batch_id = int(cur.lastrowid)
        audit.log(conn, actor, "batch.create", f"exam_batches:{batch_id}", at=at,
                  after={"code": code, "template_id": template_id, "bank_version_id": bank_version_id,
                         "start_at": start_at, "end_at": end_at, "max_attempts": max_attempts,
                         "allow_retake": allow_retake, "examinee_list": names, "status": status})
    return dict(_row(conn, "exam_batches", batch_id))


def set_batch_status(conn: sqlite3.Connection, actor: str, batch_id: int, status: str) -> dict[str, Any]:
    if status not in BATCH_STATUSES:
        raise bad_request(f"status 只能是 {BATCH_STATUSES}")
    at = now_iso()
    with write_tx(conn):
        before = dict(_row(conn, "exam_batches", batch_id))
        conn.execute("UPDATE exam_batches SET status = ? WHERE id = ?", (status, batch_id))
        audit.log(conn, actor, "batch.status", f"exam_batches:{batch_id}", at=at,
                  before={"status": before["status"]}, after={"status": status})
    return dict(_row(conn, "exam_batches", batch_id))


def pending_grading(conn: sqlite3.Connection) -> list[dict[str, Any]]:
    rows = conn.execute(
        "SELECT aa.*, a.submitted_at, a.paper_id, u.employee_no, u.name AS user_name "
        "FROM attempt_answers aa JOIN attempts a ON a.id = aa.attempt_id "
        "JOIN users u ON u.id = a.user_id WHERE aa.graded_result = 'pending' AND a.exam_mode = 'managed' "
        "ORDER BY a.submitted_at, aa.attempt_id, aa.stable_id"
    ).fetchall()
    cache: dict[int, dict[str, dict[str, Any]]] = {}
    out = []
    for r in rows:
        if r["paper_id"] not in cache:
            cache[r["paper_id"]] = {s["stable_id"]: s for s in read_snapshot(conn, r["paper_id"])}
        snap = cache[r["paper_id"]].get(r["stable_id"], {})
        out.append({
            "attempt_id": r["attempt_id"], "stable_id": r["stable_id"],
            "employee_no": r["employee_no"], "name": r["user_name"],
            "submitted_at": r["submitted_at"], "stem": snap.get("stem", ""),
            "user_text": r["user_answer"] or "", "reference": snap.get("answer", ""),
            "max_score": snap.get("score", 0), "score": r["score"],
        })
    return out


def grade_item(conn: sqlite3.Connection, actor: str, body: Any) -> dict[str, Any]:
    attempt_id = int(getattr(body, "attempt_id", 0) or 0)
    stable_id = getattr(body, "stable_id", None)
    score = float(getattr(body, "score", 0) or 0)
    comment = getattr(body, "comment", None)
    at = now_iso()
    with write_tx(conn):
        attempt = _row(conn, "attempts", attempt_id)
        if attempt["exam_mode"] == "self_service":
            raise conflict("自主测试由本人自评，不进入管理阅卷")
        snap = next((s for s in read_snapshot(conn, attempt["paper_id"]) if s["stable_id"] == stable_id), None)
        if snap is None:
            raise not_found("该考试卷内没有这道题")
        max_score = float(snap["score"])
        if score < 0 or score > max_score:
            raise bad_request(f"人工分必须在 0 ~ {fmt_num(max_score)} 之间")
        before = dict(conn.execute(
            "SELECT * FROM attempt_answers WHERE attempt_id = ? AND stable_id = ?", (attempt_id, stable_id)
        ).fetchone() or {})
        if before.get("graded_result") != "pending":
            raise conflict("该题不在待人工阅卷队列")
        audit_id = audit.log(conn, actor, "grading.manual", f"attempts:{attempt_id}/{stable_id}", at=at,
                             before={"score": before.get("score"), "result": before.get("graded_result")},
                             after={"score": score, "comment": comment},
                             detail="简答题人工阅卷 + 成绩更正审计")
        conn.execute(
            "UPDATE attempt_answers SET score = ?, graded_result = ?, graded_by = ?, graded_at = ? "
            "WHERE attempt_id = ? AND stable_id = ?",
            (score, "right" if score > 0 else "wrong", actor, at, attempt_id, stable_id),
        )
        conn.execute(
            "INSERT INTO grading_reviews (attempt_id, stable_id, reviewer, score, comment, corrected_at, audit_id) "
            "VALUES (?, ?, ?, ?, ?, ?, ?)",
            (attempt_id, stable_id, actor, score, comment, at, audit_id),
        )
        total = recompute_score(conn, attempt_id, at=at)
    return {"attempt_id": attempt_id, "stable_id": stable_id, "score": score,
            "attempt_score": total, "reviewer": actor}


def list_audit(
    conn: sqlite3.Connection,
    limit: int = 200,
    *,
    offset: int = 0,
    q: str | None = None,
    action: str | None = None,
) -> dict[str, Any]:
    clauses: list[str] = []
    params: list[Any] = []
    if action and action.strip():
        clauses.append("action = ?")
        params.append(action.strip())
    if q and q.strip():
        like = f"%{q.strip()}%"
        clauses.append("(actor LIKE ? OR COALESCE(target, '') LIKE ? OR COALESCE(detail, '') LIKE ?)")
        params.extend([like, like, like])
    where = (" WHERE " + " AND ".join(clauses)) if clauses else ""
    lim = max(1, min(1000, int(limit)))
    off = max(0, int(offset))
    total = int(conn.execute("SELECT COUNT(*) FROM audit_logs" + where, params).fetchone()[0])
    items = [
        dict(r)
        for r in conn.execute(
            "SELECT * FROM audit_logs" + where + " ORDER BY id DESC LIMIT ? OFFSET ?",
            (*params, lim, off),
        ).fetchall()
    ]
    actions = [r[0] for r in conn.execute("SELECT DISTINCT action FROM audit_logs ORDER BY action")]
    return {"items": items, "total": total, "limit": lim, "offset": off, "actions": actions}
