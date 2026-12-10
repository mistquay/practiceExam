"""进程内题库结构缓存：缓存题库静态维度与科目/标签索引，写操作或库指纹变化时自动失效。

只缓存与单个用户无关的题库结构数据（科目→题目集合、题型/保命题统计、标签/来源/专业维度）；
任何用户维度数据（练习进度、错题、考试、会话）一律实时查询，保证多用户强隔离。
"""
from __future__ import annotations

import os
import sqlite3
import threading
from typing import Any, Callable

from app.db import resolve_db_path

_LOCK = threading.RLock()
_DB_KEY: tuple[str, tuple[int, int] | None] | None = None
_STORE: dict[tuple[Any, ...], tuple[Any, Any]] = {}


def _current_db_key() -> tuple[str, tuple[int, int] | None]:
    path_str = str(resolve_db_path().resolve())
    try:
        st = os.stat(path_str)
        sig: tuple[int, int] | None = (st.st_ino, st.st_ctime_ns)
    except OSError:
        sig = None
    return (path_str, sig)


def invalidate(bank_id: int | None = None) -> None:
    """清空全部缓存或指定题库版本的缓存。"""
    with _LOCK:
        if bank_id is None:
            _STORE.clear()
        else:
            for k in [k for k in _STORE if len(k) >= 2 and k[1] == bank_id]:
                _STORE.pop(k, None)


def bank_fingerprint(conn: sqlite3.Connection, bank_id: int) -> tuple[int, int, int, int]:
    """极轻量的题库结构指纹（单条语句，命中覆盖索引），即使外部直连改库也能感知失效。"""
    row = conn.execute(
        "SELECT (SELECT COUNT(*) FROM question_versions WHERE bank_version_id = ?1 AND retired = 0), "
        "(SELECT COALESCE(MAX(id), 0) FROM question_versions WHERE bank_version_id = ?1 AND retired = 0), "
        "(SELECT COUNT(*) FROM source_files WHERE bank_version_id = ?1), "
        "(SELECT COUNT(*) FROM subjects WHERE bank_version_id = ?1)",
        (bank_id,),
    ).fetchone()
    return (int(row[0]), int(row[1]), int(row[2]), int(row[3]))


def get_or_load(
    namespace: str,
    bank_id: int,
    fingerprint: Any,
    loader: Callable[[], Any],
) -> Any:
    """按 (namespace, bank_id) 读取缓存；库切换或指纹变化时重新加载。"""
    global _DB_KEY
    db_key = _current_db_key()
    key = (namespace, bank_id)
    with _LOCK:
        if _DB_KEY != db_key:
            _STORE.clear()
            _DB_KEY = db_key
        hit = _STORE.get(key)
        if hit is not None and hit[0] == fingerprint:
            return hit[1]
    value = loader()
    with _LOCK:
        if _DB_KEY == db_key:
            _STORE[key] = (fingerprint, value)
    return value
