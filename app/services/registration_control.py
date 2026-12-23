"""注册方式控制：开放 / 邀请 / 关闭，可选用户总数上限，以及邀请码管理。

只约束自助注册；管理员新建、导入用户不受影响。
"""
from __future__ import annotations

import secrets
import sqlite3
from typing import Any

from app.services import audit
from app.services.db import write_tx
from app.services.errors import ApiError, bad_request, not_found
from app.services.util import now_iso

MODES = ('open', 'invite', 'closed')
CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'  # 去掉易混的 I/O/0/1
# 关闭注册与人数已满对外统一用此说法，不暴露真实原因。
PAUSED_MESSAGE = '系统当前负载较高，暂停新用户注册，请稍后再试'


def _setting(conn: sqlite3.Connection, key: str) -> str | None:
    row = conn.execute('SELECT value FROM app_settings WHERE key = ?', (key,)).fetchone()
    return row['value'] if row else None


def settings(conn: sqlite3.Connection) -> dict[str, Any]:
    max_users = _setting(conn, 'max_users')
    return {'mode': _setting(conn, 'registration_mode') or 'open',
            'max_users': int(max_users) if max_users else None}


def user_count(conn: sqlite3.Connection) -> int:
    return conn.execute('SELECT COUNT(*) FROM users WHERE deleted_at IS NULL').fetchone()[0]


def is_full(conn: sqlite3.Connection, max_users: int | None) -> bool:
    return max_users is not None and user_count(conn) >= max_users


def public_status(conn: sqlite3.Connection) -> dict[str, Any]:
    """对外只给注册页需要的两件事：能否注册、是否要邀请码；关闭与已满不作区分。"""
    s = settings(conn)
    accepting = s['mode'] != 'closed' and not is_full(conn, s['max_users'])
    return {'accepting': accepting, 'invite_required': accepting and s['mode'] == 'invite',
            'message': None if accepting else PAUSED_MESSAGE}


def check_and_consume(conn: sqlite3.Connection, invite_code: Any) -> int | None:
    """须在注册写事务内调用；返回本次消费的邀请码 id（非邀请模式为 None）。"""
    s = settings(conn)
    if s['mode'] == 'closed' or is_full(conn, s['max_users']):
        raise ApiError(503, PAUSED_MESSAGE)
    if s['mode'] != 'invite':
        return None
    code = invite_code.strip().upper() if isinstance(invite_code, str) else ''
    rows = conn.execute(
        'UPDATE invite_codes SET used_count = used_count + 1 '
        'WHERE code = ? AND revoked_at IS NULL AND used_count < max_uses RETURNING id', (code,)).fetchall()
    if not rows:
        raise bad_request('邀请码无效、已用完或已作废')
    return rows[0]['id']


def admin_view(conn: sqlite3.Connection) -> dict[str, Any]:
    invites = [dict(r) for r in conn.execute(
        'SELECT id, code, max_uses, used_count, note, created_by, created_at, revoked_at '
        'FROM invite_codes ORDER BY id DESC')]
    used_by: dict[int, list[str]] = {}
    for r in conn.execute('SELECT invite_code_id, employee_no FROM users '
                          'WHERE invite_code_id IS NOT NULL ORDER BY id'):
        used_by.setdefault(r['invite_code_id'], []).append(r['employee_no'])
    for invite in invites:
        invite['used_by'] = used_by.get(invite['id'], [])
    return {**settings(conn), 'user_count': user_count(conn), 'invites': invites}


def update_settings(conn: sqlite3.Connection, actor: str, mode: str, max_users: int | None) -> dict[str, Any]:
    if mode not in MODES:
        raise bad_request('注册方式无效')
    at = now_iso()
    with write_tx(conn):
        before = settings(conn)
        for key, value in (('registration_mode', mode), ('max_users', '' if max_users is None else str(max_users))):
            conn.execute(
                'INSERT INTO app_settings (key, value, updated_at, updated_by) VALUES (?,?,?,?) '
                'ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at, '
                'updated_by=excluded.updated_by', (key, value, at, actor))
        audit.log(conn, actor, 'registration.settings', 'app_settings:registration',
                  before=before, after={'mode': mode, 'max_users': max_users})
    return admin_view(conn)


def create_invite(conn: sqlite3.Connection, actor: str, max_uses: int, note: str) -> dict[str, Any]:
    with write_tx(conn):
        while True:
            code = ''.join(secrets.choice(CODE_ALPHABET) for _ in range(8))
            if not conn.execute('SELECT 1 FROM invite_codes WHERE code = ?', (code,)).fetchone():
                break
        cur = conn.execute(
            'INSERT INTO invite_codes (code, max_uses, note, created_by, created_at) VALUES (?,?,?,?,?)',
            (code, max_uses, note.strip(), actor, now_iso()))
        audit.log(conn, actor, 'registration.invite_create', f'invite_codes:{cur.lastrowid}',
                  after={'code': code, 'max_uses': max_uses})
    return {'id': cur.lastrowid, 'code': code}


def revoke_invite(conn: sqlite3.Connection, actor: str, invite_id: int) -> dict[str, Any]:
    with write_tx(conn):
        row = conn.execute('SELECT code, revoked_at FROM invite_codes WHERE id = ?', (invite_id,)).fetchone()
        if row is None:
            raise not_found('邀请码不存在')
        if row['revoked_at'] is None:
            conn.execute('UPDATE invite_codes SET revoked_at = ? WHERE id = ?', (now_iso(), invite_id))
            audit.log(conn, actor, 'registration.invite_revoke', f'invite_codes:{invite_id}',
                      after={'code': row['code']})
    return {'ok': True}
