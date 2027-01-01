"""题目原因说明（AI 整理）：不能选的选项错在哪、判断题错在哪或要点、记忆点。

说明里等于写着答案：只有已经给出参考答案的接口才能带上，考试作答、练习取题都不带。
按 stable_id + version_hash 取，题目版本对不上的不显示。
"""
from __future__ import annotations

import json
import sqlite3
from collections.abc import Iterable
from typing import Any

from app.models import QTYPE_JUDGE


def lookup(conn: sqlite3.Connection, rows: Iterable[sqlite3.Row]) -> dict[str, dict[str, Any]]:
    """rows 为 question_versions 的行；返回 stable_id → {title, reasons: [{keys, text}], tip}，没有说明的题不在里面。"""
    by_key = {(r["stable_id"], r["version_hash"]): r for r in rows}
    out = {}
    for e in conn.execute(
            "SELECT e.* FROM json_each(?) k JOIN question_explanations e "
            "ON e.stable_id = json_extract(k.value, '$[0]') AND e.version_hash = json_extract(k.value, '$[1]')",
            (json.dumps(list(by_key)),)):
        q = by_key[(e["stable_id"], e["version_hash"])]
        judge = q["qtype"] == QTYPE_JUDGE
        out[e["stable_id"]] = {
            "title": "为什么不能选" if not judge else "要点" if q["answer"] == "A" else "错在哪",
            # 判断题说的是整句话，不标选项字母
            "reasons": [{"keys": [] if judge else x["keys"], "text": x["reason"]} for x in json.loads(e["reasons"])],
            "tip": e["tip"],
        }
    return out


def for_user(conn: sqlite3.Connection, user: dict | sqlite3.Row, rows: Iterable[sqlite3.Row]) -> dict[str, dict[str, Any]]:
    """页面用：本人有考试没交卷时一律不给。"""
    from app.services.ai_context import ongoing_exam
    return {} if ongoing_exam(conn, user["id"]) else lookup(conn, rows)
