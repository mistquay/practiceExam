"""题目笔记：每个用户每道题（按 stable_id 身份）一条纯文本笔记，仅本人可见。"""
from __future__ import annotations

import sqlite3
from typing import Any

from app.services.db import write_tx
from app.services.errors import bad_request, not_found
from app.services.saved_questions import saved_questions
from app.services.util import now_iso


def list_notes(conn: sqlite3.Connection, user: dict | sqlite3.Row) -> list[dict[str, Any]]:
    rows = conn.execute(
        "SELECT stable_id, content, updated_at FROM question_notes WHERE user_id = ?", (user["id"],)
    ).fetchall()
    return [dict(r) for r in rows]


def list_note_questions(conn: sqlite3.Connection, user: dict | sqlite3.Row) -> list[dict[str, Any]]:
    """笔记题库：本人写过笔记的题目全文，最近改过的在前。笔记内容由 list_notes 提供。"""
    return saved_questions(conn, user, "question_notes", "updated_at")


def save_note(conn: sqlite3.Connection, user: dict | sqlite3.Row, stable_id: str, content: str) -> dict[str, Any]:
    content = content.strip()
    if not content:
        raise bad_request("笔记内容不能为空")
    if conn.execute("SELECT 1 FROM questions WHERE stable_id = ?", (stable_id,)).fetchone() is None:
        raise not_found("题目不存在")
    at = now_iso()
    with write_tx(conn):
        conn.execute(
            "INSERT INTO question_notes (user_id, stable_id, content, created_at, updated_at) VALUES (?, ?, ?, ?, ?) "
            "ON CONFLICT(user_id, stable_id) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at",
            (user["id"], stable_id, content, at, at),
        )
    return {"stable_id": stable_id, "content": content, "updated_at": at}


def delete_note(conn: sqlite3.Connection, user: dict | sqlite3.Row, stable_id: str) -> None:
    with write_tx(conn):
        cur = conn.execute("DELETE FROM question_notes WHERE user_id = ? AND stable_id = ?", (user["id"], stable_id))
    if cur.rowcount == 0:
        raise not_found("笔记不存在")
