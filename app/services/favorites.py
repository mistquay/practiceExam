"""题目收藏：每个用户每道题（按 stable_id 身份）一条，仅本人可见。"""
from __future__ import annotations

import sqlite3
from typing import Any

from app.services.db import write_tx
from app.services.errors import not_found
from app.services.saved_questions import saved_questions
from app.services.util import now_iso


def favorite_ids(conn: sqlite3.Connection, user: dict | sqlite3.Row) -> list[str]:
    return [r[0] for r in conn.execute("SELECT stable_id FROM question_favorites WHERE user_id = ?", (user["id"],))]


def list_favorites(conn: sqlite3.Connection, user: dict | sqlite3.Row) -> list[dict[str, Any]]:
    return saved_questions(conn, user, "question_favorites", "created_at")


def add_favorite(conn: sqlite3.Connection, user: dict | sqlite3.Row, stable_id: str) -> None:
    if conn.execute("SELECT 1 FROM questions WHERE stable_id = ?", (stable_id,)).fetchone() is None:
        raise not_found("题目不存在")
    with write_tx(conn):
        conn.execute("INSERT INTO question_favorites (user_id, stable_id, created_at) VALUES (?, ?, ?) "
                     "ON CONFLICT(user_id, stable_id) DO NOTHING", (user["id"], stable_id, now_iso()))


def remove_favorite(conn: sqlite3.Connection, user: dict | sqlite3.Row, stable_id: str) -> None:
    """没收藏过也算成功：可能已在另一台设备上移出。"""
    with write_tx(conn):
        conn.execute("DELETE FROM question_favorites WHERE user_id = ? AND stable_id = ?", (user["id"], stable_id))
