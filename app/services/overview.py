"""学习台概况：今日答题、近 7 天节奏、连续学习天数、正确率、错题本、进行中与最近模拟考试。"""
from __future__ import annotations

import sqlite3
from datetime import date, timedelta, timezone

from app.config import LOCAL_UTC_OFFSET_HOURS
from app.services.util import utcnow

_LOCAL = timezone(timedelta(hours=LOCAL_UTC_OFFSET_HOURS))
_OFFSET_MOD = f"{LOCAL_UTC_OFFSET_HOURS:+d} hours"


def overview(conn: sqlite3.Connection, user, bank: int) -> dict:
    today = utcnow().astimezone(_LOCAL).date()
    uid = user["id"]

    # 1) 按本地日期在 SQLite 侧直接聚合，避免把全部历史答题拉回 Python 逐行解析时间。
    per_day: dict[date, int] = {}
    for r in conn.execute(
        "SELECT date(answered_at, ?) AS d, COUNT(*) AS n FROM practice_records "
        "WHERE user_id = ? AND bank_version_id = ? GROUP BY d",
        (_OFFSET_MOD, uid, bank),
    ):
        if r["d"]:
            per_day[date.fromisoformat(r["d"])] = int(r["n"])

    # 2) 每题最近一次作答的题数与正确率，单条 SQL 覆盖索引完成聚合。
    stat = conn.execute(
        "SELECT COUNT(*) AS answered, "
        "SUM(CASE WHEN is_correct IS NOT NULL THEN 1 ELSE 0 END) AS graded, "
        "SUM(CASE WHEN is_correct = 1 THEN 1 ELSE 0 END) AS right_cnt "
        "FROM (SELECT is_correct, MAX(id) FROM practice_records "
        "WHERE user_id = ? AND bank_version_id = ? GROUP BY stable_id)",
        (uid, bank),
    ).fetchone()
    answered = int(stat["answered"] or 0)
    graded = int(stat["graded"] or 0)
    right_cnt = int(stat["right_cnt"] or 0)

    # 今天还没练时从昨天往前数，避免早上打开就显示断签
    streak, day = 0, today if per_day.get(today) else today - timedelta(days=1)
    while per_day.get(day):
        streak, day = streak + 1, day - timedelta(days=1)

    exams = [dict(r) for r in conn.execute(
        "SELECT id, submitted_at, score, status FROM attempts WHERE user_id = ? AND exam_mode = 'self_service' "
        "AND submitted_at IS NOT NULL ORDER BY submitted_at DESC LIMIT 6", (uid,))]

    ongoing = [
        {
            "id": r["id"],
            "name": "模拟考试" if r["exam_mode"] == "self_service" else r["template_name"],
            "template_name": r["template_name"],
            "deadline_at": r["deadline_at"],
            "status": r["status"],
        }
        for r in conn.execute(
            "SELECT a.id, a.exam_mode, a.deadline_at, a.status, t.name AS template_name "
            "FROM attempts a JOIN papers p ON p.id = a.paper_id "
            "JOIN paper_templates t ON t.id = p.template_id "
            "WHERE a.user_id = ? AND a.status = 'in_progress' ORDER BY a.started_at DESC",
            (uid,),
        )
    ]

    return {
        "today": per_day.get(today, 0),
        "last7": [{"date": (today - timedelta(days=i)).isoformat(), "count": per_day.get(today - timedelta(days=i), 0)}
                  for i in range(6, -1, -1)],
        "streak": streak,
        "answered": answered,
        "accuracy": round(100 * right_cnt / graded) if graded else None,
        "wrong_book": conn.execute(
            "SELECT COUNT(*) FROM wrong_book WHERE user_id = ? AND bank_version_id = ?",
            (uid, bank),
        ).fetchone()[0],
        "recent_exams": exams[::-1],
        "ongoing_exams": ongoing,
    }
