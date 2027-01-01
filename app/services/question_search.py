"""按题干 / 选项 / 答案搜题并列出出处（题库版本 + 原始题库文件）。登录即可用。"""
from __future__ import annotations

import json
import sqlite3
from collections import defaultdict
from pathlib import PurePosixPath
from typing import Any

from app.services import explanations

# 选择、判断题的 answer 是字母，答案文本已在选项里，只有简答题按答案列匹配
_MATCH = (
    "(instr(lower(qv.stem), lower(?)) > 0"
    " OR EXISTS (SELECT 1 FROM json_each(qv.options) o WHERE instr(lower(o.value), lower(?)) > 0)"
    " OR (qv.qtype = '简答题' AND instr(lower(qv.answer), lower(?)) > 0))"
)


def search(conn: sqlite3.Connection, user: dict | sqlite3.Row, q: str, *, limit: int, offset: int) -> dict[str, Any]:
    """关键词按空白拆分，各词都要命中（题干里「（  ）」空格数不一，整句粘贴也能搜到）。"""
    words = q.split()
    if not words:
        return {"items": [], "total": 0, "limit": limit, "offset": offset}
    where = " AND ".join([_MATCH] * len(words))
    params = [w for w in words for _ in range(3)]
    base = (
        "FROM question_versions qv JOIN bank_versions b ON b.id = qv.bank_version_id "
        f"WHERE b.status = 'active' AND qv.retired = 0 AND {where}"
    )
    total = conn.execute(f"SELECT COUNT(*) {base}", params).fetchone()[0]
    rows = conn.execute(
        f"SELECT qv.*, b.name AS bank_name {base} ORDER BY qv.bank_version_id, qv.source_file_id, qv.source_row, qv.id "
        "LIMIT ? OFFSET ?", (*params, limit, offset)).fetchall()
    sources = _sources(conn, rows)
    why = explanations.for_user(conn, user, rows)
    items = [{
        "stable_id": r["stable_id"],
        "bank_name": r["bank_name"],
        "qtype": r["qtype"],
        "stem": r["stem"],
        "options": json.loads(r["options"]),
        "answer": r["answer"],
        "why": why.get(r["stable_id"]),
        "outline_l1": r["outline_l1"],
        "outline_l2": r["outline_l2"],
        "is_protected": bool(r["is_protected"]),
        "sources": sources.get((r["bank_version_id"], r["stable_id"]), []),
    } for r in rows]
    return {"items": items, "total": total, "limit": limit, "offset": offset}


def _sources(conn: sqlite3.Connection, rows: list[sqlite3.Row]) -> dict[tuple[int, str], list[dict]]:
    """一题可出现在多个文件 / 工作表；行号、题号只属于代表行所在的那个文件。"""
    if not rows:
        return {}
    keys = json.dumps([[r["bank_version_id"], r["stable_id"]] for r in rows])
    rep = {(r["bank_version_id"], r["stable_id"]): r for r in rows}
    out: dict[tuple[int, str], list[dict]] = defaultdict(list)
    for s in conn.execute(
        "SELECT qs.bank_version_id, qs.stable_id, sf.id, sf.rel_path, sf.sheet FROM question_sources qs "
        "JOIN source_files sf ON sf.id = qs.source_file_id "
        "JOIN json_each(?) k ON qs.bank_version_id = json_extract(k.value, '$[0]') AND qs.stable_id = json_extract(k.value, '$[1]') "
        "ORDER BY sf.rel_path, sf.sheet", (keys,)):
        key = (s["bank_version_id"], s["stable_id"])
        r = rep[key]
        own = s["id"] == r["source_file_id"]
        seq = (r["seq_in_file"] or "").strip()
        path = PurePosixPath(s["rel_path"])
        out[key].append({
            "file": path.name,
            "dir": str(path.parent) if str(path.parent) != "." else "",
            "sheet": s["sheet"].strip(),
            "row": r["source_row"] if own else None,
            "seq": seq if own and seq.isdigit() else None,
        })
    return out
