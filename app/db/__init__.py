"""SQLite 连接工厂（WAL + 外键 + busy_timeout + 内存页缓存/mmap）。

运行时与 ETL 共用；不依赖 ORM。数据库路径优先取参数，其次环境变量 EXAM_DB_PATH，
最后默认 <repo>/data/exam.db。
"""
from __future__ import annotations

import os
import sqlite3
import threading
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_DB_PATH = REPO_ROOT / "data" / "exam.db"

_WAL_LOCK = threading.Lock()
_WAL_INITIALIZED: set[str] = set()


def resolve_db_path(path: str | os.PathLike | None = None) -> Path:
    if path:
        return Path(path)
    env = os.environ.get("EXAM_DB_PATH")
    return Path(env) if env else DEFAULT_DB_PATH


def mark_db_uninitialized(path: str | os.PathLike | None = None) -> None:
    """数据库路径变更或回滚时清除 WAL 初始化标记。"""
    with _WAL_LOCK:
        if path is None:
            _WAL_INITIALIZED.clear()
        else:
            _WAL_INITIALIZED.discard(str(resolve_db_path(path).resolve()))


def connect(path: str | os.PathLike | None = None, *, busy_timeout_ms: int = 5000) -> sqlite3.Connection:
    """打开独立连接并设置性能 PRAGMA。返回的连接 row_factory=sqlite3.Row。

    同步 yield 依赖、路由和清理可能在不同线程池 worker 执行，因此允许
    连接在线程间顺序交接。连接仍由调用方独占并归还/关闭，不能并行共享；
    写操作继续通过 services.db.write_tx 串行化。
    """
    db_path = resolve_db_path(path)
    key = str(db_path.resolve())
    need_wal = key not in _WAL_INITIALIZED
    if need_wal:
        db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(db_path, timeout=busy_timeout_ms / 1000, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    if need_wal:
        with _WAL_LOCK:
            if key not in _WAL_INITIALIZED:
                conn.execute("PRAGMA journal_mode=WAL")
                _WAL_INITIALIZED.add(key)
    conn.execute("PRAGMA synchronous=NORMAL")
    conn.execute("PRAGMA foreign_keys=ON")
    conn.execute(f"PRAGMA busy_timeout={int(busy_timeout_ms)}")
    conn.execute("PRAGMA cache_size=-64000")
    conn.execute("PRAGMA temp_store=MEMORY")
    conn.execute("PRAGMA mmap_size=268435456")
    return conn
