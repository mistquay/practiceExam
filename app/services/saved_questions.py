"""收藏列表与笔记题库共用的取题：按 stable_id 取题目全文（含答案、解析、原因说明），只查本人。"""
from __future__ import annotations

import json
import sqlite3
from typing import Any

from app.services import explanations
from app.services.trap_diff import trap_diff


def saved_questions(conn: sqlite3.Connection, user: dict | sqlite3.Row, table: str, at: str) -> list[dict[str, Any]]:
    """table / at 由调用方写死（收藏表 + 收藏时间、笔记表 + 更新时间），最近的在前。

    同一题有多个版本时取已发布题库里的现行版本。
    """
    rows = conn.execute(
        f"SELECT s.{at} AS saved_at, qv.* FROM {table} s "
        "JOIN question_versions qv ON qv.id = ("
        "  SELECT v.id FROM question_versions v JOIN bank_versions b ON b.id = v.bank_version_id "
        "  WHERE v.stable_id = s.stable_id ORDER BY (b.status = 'active' AND v.retired = 0) DESC, v.id DESC LIMIT 1) "
        f"WHERE s.user_id = ? ORDER BY s.{at} DESC, s.rowid DESC", (user["id"],)).fetchall()
    why = explanations.for_user(conn, user, rows)
    return [{
        "stable_id": r["stable_id"], "saved_at": r["saved_at"], "version_id": r["id"], "qtype": r["qtype"],
        "stem": r["stem"], "options": json.loads(r["options"]), "score": r["score"], "answer": r["answer"],
        "analysis": r["analysis"], "basis": r["basis"],
        "analysis_diff": trap_diff(r["qtype"], r["answer"], r["stem"], r["analysis"]),
        "why": why.get(r["stable_id"]),
        "outline_l2": r["outline_l2"], "is_protected": int(r["is_protected"]),
    } for r in rows]
