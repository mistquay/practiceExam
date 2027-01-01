"""题目原因说明：把生成结果打包成可单独传送的数据文件，再导入数据库。

  打包：python -m etl explanations --pack <all.jsonl> --out <输出.jsonl.gz>
  导入：python -m etl explanations --file <.jsonl 或 .jsonl.gz> [--db <路径>]   可重复执行

仓库是公开的，数据文件不进仓库也不进镜像，单独传到服务器导入。只留页面要用的正文（reasons 的选项和原因、tip）；把握程度、可疑标记等内部字段不进数据文件，也不入库。
"""
from __future__ import annotations

import gzip
import json
from pathlib import Path

from app.db import connect
from app.services.db import write_tx


def read(path: Path) -> list[dict]:
    """读取 .jsonl 或 .jsonl.gz，只留可展示的字段；原因和记忆点都空的题不要。"""
    raw = path.read_bytes()
    text = (gzip.decompress(raw) if path.suffix == ".gz" else raw).decode("utf-8")
    rows = []
    for line in text.splitlines():
        r = json.loads(line)
        if r["reasons"] or r["tip"]:
            rows.append({"stable_id": r["stable_id"], "version_hash": r["version_hash"],
                         "reasons": [{"keys": x["keys"], "reason": x["reason"]} for x in r["reasons"]], "tip": r["tip"]})
    return sorted(rows, key=lambda r: (r["stable_id"], r["version_hash"]))


def pack(source: Path, target: Path) -> dict:
    """同样的输入每次打包结果逐字节一致（排序，gzip 不写时间）。"""
    rows = read(source)
    lines = "".join(json.dumps(r, ensure_ascii=False, separators=(",", ":")) + "\n" for r in rows)
    target.write_bytes(gzip.compress(lines.encode("utf-8"), 9, mtime=0))
    return {"packed": len(rows), "file": str(target), "bytes": target.stat().st_size}


def load(db_path: Path, source: Path) -> dict:
    """整表换成文件里的内容，重复执行结果相同。"""
    rows = read(source)
    conn = connect(db_path)
    try:
        with write_tx(conn):
            conn.execute("DELETE FROM question_explanations")
            conn.executemany(
                "INSERT INTO question_explanations (stable_id, version_hash, reasons, tip) VALUES (?, ?, ?, ?)",
                [(r["stable_id"], r["version_hash"], json.dumps(r["reasons"], ensure_ascii=False), r["tip"]) for r in rows])
        matched = conn.execute(
            "SELECT COUNT(*) FROM question_explanations e WHERE EXISTS (SELECT 1 FROM question_versions qv "
            "JOIN bank_versions b ON b.id = qv.bank_version_id WHERE b.status = 'active' AND qv.retired = 0 "
            "AND qv.stable_id = e.stable_id AND qv.version_hash = e.version_hash)").fetchone()[0]
    finally:
        conn.close()
    return {"imported": len(rows), "shown": matched, "version_mismatch": len(rows) - matched}
