"""登录即可练习全部 active 题库；参考答案仅进入练习 DTO，绝不写 attempts。

练习与考试隔离的是权限、DTO 和作答记录，不再通过隐藏考试池限制练习。
"""
from __future__ import annotations

import json
import random
import sqlite3
from typing import Any

from app.config import MAX_PRACTICE_COUNT
from app.rules.scoring import grade
from app.services import explanations
from app.services.errors import bad_request, not_found
from app.services.records import record_answer
from app.services.trap_diff import trap_diff
from app.services.util import now_iso

PRACTICE_DTO_KEYS = (
    "stable_id", "bank_id", "qtype", "stem", "options", "score", "answer",
    "analysis", "analysis_diff", "basis", "outline_l1", "outline_l2", "specialty_name", "is_required", "is_protected", "version_hash",
)


def _loads(value: Any, default: Any) -> Any:
    if value is None:
        return default
    if isinstance(value, (list, dict)):
        return value
    try:
        return json.loads(value)
    except (TypeError, ValueError):
        return default


def active_bank_id(conn: sqlite3.Connection, bank_id: Any = None) -> int:
    if bank_id not in (None, ""):
        row = conn.execute("SELECT id, status FROM bank_versions WHERE id = ?", (int(bank_id),)).fetchone()
    else:
        row = conn.execute("SELECT id, status FROM bank_versions WHERE status = 'active' ORDER BY id LIMIT 1").fetchone()
    if row is None or row["status"] != "active":
        raise not_found("题库版本不存在或未发布")
    return int(row["id"])


def filters(conn: sqlite3.Connection, user, *, bank_id=None, include_facets: bool = True, **kwargs) -> dict:
    from app.services.practice_selection import selection, matching_count, tag_facets, source_facets, specialty_facets
    bank = active_bank_id(conn, bank_id)
    sql, params = selection(conn, user, bank=bank, **kwargs)
    total = matching_count(conn, sql, params)
    if not include_facets:
        return {"bank_id": bank, "total": total}
    return {"bank_id": bank, "tags": tag_facets(conn, bank), "sources": source_facets(conn, bank),
            "specialties": specialty_facets(conn, bank),
            "total": total}


def questions(conn: sqlite3.Connection, user, *, bank_id=None, count: Any = 20, offset: int = 0,
              order: str = "sequence", stable_ids: list[str] | None = None, study: bool = False, **kwargs) -> dict:
    """study：看题模式，直接显示答案，所以带上原因说明；练习取题不带，提交后由 submit 给。"""
    from app.services.practice_selection import selection, matching_count
    bank = active_bank_id(conn, bank_id)
    sql, params = selection(conn, user, bank=bank, order=order, **kwargs)
    if stable_ids:
        if len(stable_ids) > MAX_PRACTICE_COUNT:
            raise bad_request("最多恢复200道题")
        sql += " AND qv.stable_id IN (" + ",".join("?" for _ in stable_ids) + ")"
        params.extend(stable_ids)
    try:
        limit = int(count)
    except (TypeError, ValueError):
        raise bad_request("题目数量必须是整数")
    if not 1 <= limit <= MAX_PRACTICE_COUNT:
        raise bad_request(f"题目数量需为 1~{MAX_PRACTICE_COUNT} 的整数")
    if order == "random":
        # 先只取匹配的主键 id 并在内存随机抽样，再按主键批量回表，
        # 省去一次 COUNT(*) 扫描并避免 SQLite 对全量长文本做 ORDER BY RANDOM()。
        all_ids = [r[0] for r in conn.execute("SELECT qv.id" + sql, params)]
        total = len(all_ids)
        if not total:
            rows = []
        else:
            picked = random.sample(all_ids, min(limit, total))
            marks = ",".join("?" for _ in picked)
            by_id = {
                r["id"]: r
                for r in conn.execute(f"SELECT * FROM question_versions WHERE id IN ({marks})", picked)
            }
            rows = [by_id[qid] for qid in picked if qid in by_id]
    else:
        total = matching_count(conn, sql, params)
        # active stable_id 唯一，来源使用 EXISTS，避免 JOIN 放大和重复出题。
        rows = conn.execute("SELECT qv.*" + sql + " ORDER BY qv.id LIMIT ? OFFSET ?", (*params, limit, offset)).fetchall()
    why = explanations.for_user(conn, user, rows) if study else {}
    out = []
    for row in rows:
        out.append({
            "stable_id": row["stable_id"], "bank_id": bank, "qtype": row["qtype"],
            "version_hash": row["version_hash"],
            "stem": row["stem"], "options": _loads(row["options"], {}),
            "score": row["score"], "answer": row["answer"], "analysis": row["analysis"],
            "analysis_diff": trap_diff(row["qtype"], row["answer"], row["stem"], row["analysis"]),
            "basis": row["basis"], "outline_l1": row["outline_l1"], "outline_l2": row["outline_l2"],
            "specialty_name": None, "is_required": int(row["is_required"]),
            "is_protected": int(row["is_protected"]),
            **({"why": why.get(row["stable_id"])} if study else {}),
        })
    return {"questions": out, "total": total, "returned": len(out)}


def submit(conn: sqlite3.Connection, user: dict | sqlite3.Row, *, bank_id: Any,
           stable_id: str, user_answer: str | None) -> dict[str, Any]:
    bank = active_bank_id(conn, bank_id)
    row = conn.execute(
        "SELECT * FROM question_versions WHERE bank_version_id = ? AND stable_id = ? AND retired = 0",
        (bank, stable_id),
    ).fetchone()
    if row is None:
        raise not_found("题目不存在")
    snapshot = {
        "qtype": row["qtype"], "answer": row["answer"],
        "score": row["score"] if row["score"] is not None else 0.0,
    }
    earned, result = grade(snapshot, user_answer)
    is_correct = None if result == "pending" else bool(result == "right")
    at = now_iso()
    from app.services.db import write_tx

    with write_tx(conn):
        conn.execute(
            "INSERT INTO practice_records (user_id, stable_id, bank_version_id, question_version_id, "
            "user_answer, is_correct, answered_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
            (user["id"], stable_id, bank, row["id"], user_answer or None,
             None if is_correct is None else int(is_correct), at),
        )
        record_answer(conn, user_id=user["id"], stable_id=stable_id, bank_version_id=bank,
                      qtype=row["qtype"], result=result, answer=user_answer, at=at)
    return {
        "stable_id": stable_id, "is_correct": is_correct, "graded_result": result,
        "correct_answer": row["answer"], "answer": row["answer"],
        "analysis": row["analysis"], "basis": row["basis"],
        "analysis_diff": trap_diff(row["qtype"], row["answer"], row["stem"], row["analysis"]),
        "why": explanations.for_user(conn, user, [row]).get(stable_id),
        "earned": earned, "score": snapshot["score"],
    }
