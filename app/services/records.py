"""个人记录：错题本 / 练习记录（服务端持久化，按 user_id 严格隔离）。"""
from __future__ import annotations

import sqlite3
from typing import Any

from app import config
from app.models import QTYPE_SHORT
from app.services.errors import not_found
from app.services.db import write_tx


def record_answer(conn: sqlite3.Connection, *, user_id: int, stable_id: str, bank_version_id: int,
                  qtype: str, result: str, answer: str | None, at: str) -> None:
    """练习 / 考试判分后同步错题本（调用方负责事务）。

    答错或客观题未作答：进错题本（已在则错误次数 +1）并清零连续答对；
    答对：已在错题本的题连续答对 +1，达到 WRONG_BOOK_MASTER_STREAK 即移出；
    pending（待评分）与简答题未作答不处理。
    """
    if result == "wrong" or (result == "blank" and qtype != QTYPE_SHORT):
        conn.execute(
            "INSERT INTO wrong_book (user_id, stable_id, bank_version_id, wrong_count, last_wrong_at, last_answer) "
            "VALUES (?, ?, ?, 1, ?, ?) ON CONFLICT(user_id, stable_id) DO UPDATE SET "
            "wrong_count = wrong_count + 1, last_wrong_at = excluded.last_wrong_at, "
            "last_answer = excluded.last_answer, mastered = 0, correct_streak = 0",
            (user_id, stable_id, bank_version_id, at, answer or None),
        )
    elif result == "right":
        conn.execute(
            "UPDATE wrong_book SET correct_streak = correct_streak + 1 WHERE user_id = ? AND stable_id = ?",
            (user_id, stable_id),
        )
        conn.execute(
            "DELETE FROM wrong_book WHERE user_id = ? AND stable_id = ? AND correct_streak >= ?",
            (user_id, stable_id, config.WRONG_BOOK_MASTER_STREAK),
        )


def list_wrong(conn: sqlite3.Connection, user: dict | sqlite3.Row,
               bank_id: Any = None) -> list[dict[str, Any]]:
    params: list[Any] = [user["id"]]
    sql = """
        SELECT w.*, qv.stem, qv.qtype FROM wrong_book w
        LEFT JOIN question_versions qv
               ON qv.stable_id = w.stable_id AND qv.bank_version_id = w.bank_version_id AND qv.retired = 0
        WHERE w.user_id = ?
    """
    if bank_id not in (None, ""):
        sql += " AND w.bank_version_id = ?"
        params.append(int(bank_id))
    sql += " ORDER BY w.last_wrong_at DESC, w.stable_id"
    return [
        {
            "stable_id": r["stable_id"], "stem": r["stem"], "qtype": r["qtype"],
            "wrong_count": r["wrong_count"], "last_wrong_at": r["last_wrong_at"],
            "last_answer": r["last_answer"],
            "correct_streak": r["correct_streak"], "master_streak": config.WRONG_BOOK_MASTER_STREAK,
            "bank_version_id": r["bank_version_id"],
        }
        for r in conn.execute(sql, params).fetchall()
    ]


def remove_wrong(conn: sqlite3.Connection, user: dict | sqlite3.Row, stable_id: str) -> None:
    with write_tx(conn):
        cur = conn.execute(
            "DELETE FROM wrong_book WHERE user_id = ? AND stable_id = ?", (user["id"], stable_id)
        )
    if cur.rowcount == 0:
        raise not_found("错题记录不存在")


def clear_wrong(conn: sqlite3.Connection, user: dict | sqlite3.Row) -> int:
    with write_tx(conn):
        cur = conn.execute("DELETE FROM wrong_book WHERE user_id = ?", (user["id"],))
    return cur.rowcount


def list_practice(conn: sqlite3.Connection, user: dict | sqlite3.Row, *,
                  limit: int = 50, offset: int = 0) -> dict[str, Any]:
    limit = max(1, min(200, int(limit)))
    offset = max(0, int(offset))
    total = conn.execute(
        "SELECT COUNT(*) FROM practice_records WHERE user_id = ?", (user["id"],)
    ).fetchone()[0]
    rows = conn.execute(
        "SELECT p.*, qv.stem, qv.qtype FROM practice_records p "
        "LEFT JOIN question_versions qv ON qv.id = p.question_version_id "
        "WHERE p.user_id = ? ORDER BY p.answered_at DESC, p.id DESC LIMIT ? OFFSET ?",
        (user["id"], limit, offset),
    ).fetchall()
    records = [
        {
            "id": r["id"], "stable_id": r["stable_id"], "stem": r["stem"], "qtype": r["qtype"],
            "user_answer": r["user_answer"],
            "is_correct": None if r["is_correct"] is None else bool(r["is_correct"]),
            "answered_at": r["answered_at"],
        }
        for r in rows
    ]
    return {"records": records, "total": total, "limit": limit, "offset": offset}
