"""学习台概况：今日答题、近 7 天节奏、连续学习天数、正确率、错题本和最近模拟考试。"""
from __future__ import annotations

import sqlite3
from datetime import date, datetime, timedelta, timezone

from app.config import LOCAL_UTC_OFFSET_HOURS
from app.services.util import utcnow

_LOCAL = timezone(timedelta(hours=LOCAL_UTC_OFFSET_HOURS))


def _local_day(value: str) -> date:
    dt = datetime.fromisoformat(value)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(_LOCAL).date()


def overview(conn: sqlite3.Connection, user, bank: int) -> dict:
    today = utcnow().astimezone(_LOCAL).date()
    per_day: dict[date, int] = {}
    latest: dict[str, int | None] = {}
    for r in conn.execute(
            "SELECT stable_id, is_correct, answered_at FROM practice_records "
            "WHERE user_id = ? AND bank_version_id = ? ORDER BY id", (user["id"], bank)):
        day = _local_day(r["answered_at"])
        per_day[day] = per_day.get(day, 0) + 1
        latest[r["stable_id"]] = r["is_correct"]
    graded = [v for v in latest.values() if v is not None]
    # 今天还没练时从昨天往前数，避免早上打开就显示断签
    streak, day = 0, today if per_day.get(today) else today - timedelta(days=1)
    while per_day.get(day):
        streak, day = streak + 1, day - timedelta(days=1)
    exams = [dict(r) for r in conn.execute(
        "SELECT id, submitted_at, score, status FROM attempts WHERE user_id = ? AND exam_mode = 'self_service' "
        "AND submitted_at IS NOT NULL ORDER BY submitted_at DESC LIMIT 6", (user["id"],))]
    return {
        "today": per_day.get(today, 0),
        "last7": [{"date": (today - timedelta(days=i)).isoformat(), "count": per_day.get(today - timedelta(days=i), 0)}
                  for i in range(6, -1, -1)],
        "streak": streak,
        "answered": len(latest),
        "accuracy": round(100 * sum(graded) / len(graded)) if graded else None,
        "wrong_book": conn.execute("SELECT COUNT(*) FROM wrong_book WHERE user_id = ? AND bank_version_id = ?",
                                   (user["id"], bank)).fetchone()[0],
        "recent_exams": exams[::-1],
    }
