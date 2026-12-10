"""连接池与写事务。

SQLite WAL 只有一个写者。集中考试 50 人同时交卷时，如果每个请求各自
`BEGIN DEFERRED`，会在升级为写锁时撞 `database is locked`。这里把所有写事务
收敛到一个入口：进程内互斥锁 + `BEGIN IMMEDIATE` + busy_timeout + 有限重试，
保证并发交卷 0 锁错、0 丢分（跨进程时靠 busy_timeout 与重试）。

连接池复用已打开的 SQLite 连接与 64MB 页缓存，避免每请求重复建连和冷读；
当 EXAM_DB_PATH 切换或底层文件被替换时自动关闭旧池连接，兼容 Windows 文件锁。
"""
from __future__ import annotations

import atexit
import os
import sqlite3
import threading
import time
from collections import deque
from contextlib import contextmanager
from typing import Iterator

from app.config import WRITE_RETRY, WRITE_RETRY_SLEEP
from app.db import connect, mark_db_uninitialized, resolve_db_path

_WRITE_LOCK = threading.RLock()
_POOL_LOCK = threading.Lock()
_POOL_MAX = 16
_POOL_PATH: str | None = None
_POOL_SIG: tuple[int, int] | None = None
_POOL: deque[sqlite3.Connection] = deque()


def _file_sig(path_str: str) -> tuple[int, int] | None:
    try:
        st = os.stat(path_str)
        return (st.st_ino, st.st_ctime_ns)
    except OSError:
        return None


def _drain_pool_locked() -> None:
    global _POOL_PATH, _POOL_SIG
    while _POOL:
        conn = _POOL.popleft()
        try:
            conn.close()
        except sqlite3.Error:
            pass
    _POOL_PATH = None
    _POOL_SIG = None


def close_pool() -> None:
    """关闭并清空全部池化连接（应用退出、切库或回滚时调用）。"""
    with _POOL_LOCK:
        _drain_pool_locked()
    from app.services import cache
    cache.invalidate()


atexit.register(close_pool)


def connection() -> sqlite3.Connection:
    return connect()


def acquire_conn() -> sqlite3.Connection:
    """从当前数据库路径的连接池借出连接；若路径切换或文件替换则重建池。"""
    global _POOL_PATH, _POOL_SIG
    key = str(resolve_db_path().resolve())
    sig = _file_sig(key)
    with _POOL_LOCK:
        old_path = _POOL_PATH
        if old_path != key or (_POOL_SIG is not None and sig is not None and _POOL_SIG != sig):
            _drain_pool_locked()
            if old_path is not None:
                mark_db_uninitialized()
            _POOL_PATH = key
            _POOL_SIG = sig
        if _POOL:
            return _POOL.pop()
    conn = connect()
    with _POOL_LOCK:
        if _POOL_PATH == key and _POOL_SIG is None:
            _POOL_SIG = _file_sig(key)
    return conn


def release_conn(conn: sqlite3.Connection) -> None:
    """归还连接到池中；若有未提交事务先回滚，池满或已切库时直接关闭。"""
    try:
        if conn.in_transaction:
            conn.rollback()
    except sqlite3.Error:
        try:
            conn.close()
        except sqlite3.Error:
            pass
        return
    key = str(resolve_db_path().resolve())
    with _POOL_LOCK:
        if _POOL_PATH == key and len(_POOL) < _POOL_MAX:
            _POOL.append(conn)
            return
    try:
        conn.close()
    except sqlite3.Error:
        pass


@contextmanager
def write_tx(conn: sqlite3.Connection) -> Iterator[sqlite3.Connection]:
    """在显式 IMMEDIATE 事务里执行写操作；异常回滚并原样抛出。"""
    last: Exception | None = None
    for attempt in range(WRITE_RETRY):
        with _WRITE_LOCK:
            try:
                conn.execute("BEGIN IMMEDIATE")
            except sqlite3.OperationalError as exc:
                last = exc
                time.sleep(WRITE_RETRY_SLEEP * (attempt + 1))
                continue
            try:
                yield conn
                conn.execute("COMMIT")
                return
            except BaseException:
                if conn.in_transaction:
                    conn.execute("ROLLBACK")
                raise
    raise RuntimeError("数据库写事务重试耗尽") from last


@contextmanager
def read_conn() -> Iterator[sqlite3.Connection]:
    conn = acquire_conn()
    try:
        yield conn
    finally:
        release_conn(conn)
