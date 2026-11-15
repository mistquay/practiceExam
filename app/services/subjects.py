"""科目与大纲。

科目 = 源工作表按「去掉编号前缀后的文件名」合并；分类规则见 fixtures/subject_catalog.yaml。
大纲 = 人员目录结构：人员目录直属文件为必学（core），「专业自选」子目录为自选（elective），
规则是「通用部分 + 一个子专业」。同一科目在不同人员目录里题目不同，按人员出题时只取该人员目录下的表。
"""
from __future__ import annotations

import re
import sqlite3
from collections import defaultdict
from functools import lru_cache
from pathlib import PurePosixPath

import yaml

from app.config import SUBJECT_CATALOG_YAML
from app.models import PERSON_CATEGORIES, QTYPES
from app.services.db import write_tx
from app.services.errors import ApiError, bad_request
from app.services.util import now_iso

_PREFIX = re.compile(r"^[0-9A-Z]+(?:-[0-9]+)?-")
ELECTIVE_DIR = "专业自选"
GENERAL_SUFFIX = "通用部分"


# ───────────────────────── 科目推导与同步 ─────────────────────────

@lru_cache(maxsize=1)
def _rules() -> tuple[list[dict], dict]:
    data = yaml.safe_load(SUBJECT_CATALOG_YAML.read_text(encoding="utf-8"))
    categories = [{**c, "patterns": [re.compile(p) for p in c.get("match", [])]} for c in data["categories"]]
    return categories, data.get("renames") or {}


def subject_name(rel_path: str) -> str:
    name = _PREFIX.sub("", PurePosixPath(rel_path).stem)
    return _rules()[1].get(name, name)


def classify(name: str) -> tuple[str, str | None, int]:
    """返回 (分类, 领域, 展示顺序)。"""
    categories, _ = _rules()
    hit = next((c for c in categories if any(p.search(name) for p in c["patterns"])), None) \
        or next(c for c in categories if c.get("default"))
    domain = name.split("-", 1)[0] if hit.get("domain") else None
    return hit["name"], domain, int(hit["order"])


def placement(rel_path: str) -> tuple[str | None, str | None]:
    """源文件在哪个人员目录、属于必学还是专业自选；不在人员目录下则都为 None。"""
    parts = PurePosixPath(rel_path).parts
    if len(parts) < 2 or parts[0] not in PERSON_CATEGORIES:
        return None, None
    elective = any(p.startswith(ELECTIVE_DIR) for p in parts[1:-1])
    return parts[0], "elective" if elective else "core"


def sync_subjects(conn: sqlite3.Connection, bank: int) -> int:
    """幂等：按当前规则重建该题库的科目归属。只处理有题目的工作表。调用方负责事务。"""
    files = conn.execute(
        "SELECT sf.id, sf.rel_path FROM source_files sf WHERE sf.bank_version_id = ? "
        "AND EXISTS (SELECT 1 FROM question_sources qs WHERE qs.source_file_id = sf.id)", (bank,)).fetchall()
    for f in files:
        name = subject_name(f["rel_path"])
        category, domain, order = classify(name)
        sid = conn.execute(
            "INSERT INTO subjects (bank_version_id, name, category, domain, sort_order) VALUES (?, ?, ?, ?, ?) "
            "ON CONFLICT(bank_version_id, name) DO UPDATE SET category = excluded.category, "
            "domain = excluded.domain, sort_order = excluded.sort_order RETURNING id",
            (bank, name, category, domain, order)).fetchone()[0]
        person, kind = placement(f["rel_path"])
        conn.execute(
            "INSERT INTO subject_sources (source_file_id, subject_id, person_category, syllabus_kind) "
            "VALUES (?, ?, ?, ?) ON CONFLICT(source_file_id) DO UPDATE SET subject_id = excluded.subject_id, "
            "person_category = excluded.person_category, syllabus_kind = excluded.syllabus_kind",
            (f["id"], sid, person, kind))
    return len(files)


# ───────────────────────── 大纲与出题范围 ─────────────────────────

def _subject_rows(conn: sqlite3.Connection, bank: int) -> list[sqlite3.Row]:
    return conn.execute(
        "SELECT s.id AS subject_id, s.name, s.domain, ss.source_file_id, ss.person_category, ss.syllabus_kind "
        "FROM subject_sources ss JOIN subjects s ON s.id = ss.subject_id WHERE s.bank_version_id = ?",
        (bank,)).fetchall()


def _check_person(person: str | None) -> str:
    if person not in PERSON_CATEGORIES:
        raise bad_request("请选择有效的人员类别")
    return person


def elective_options(conn: sqlite3.Connection, bank: int, person: str) -> list[dict]:
    """该人员可选的子专业（不含各领域的「通用部分」，通用部分随所选子专业自动纳入）。"""
    seen = {}
    for r in _subject_rows(conn, bank):
        if r["person_category"] == person and r["syllabus_kind"] == "elective" \
                and not r["name"].endswith(GENERAL_SUFFIX):
            seen[r["subject_id"]] = {"id": r["subject_id"], "name": r["name"], "domain": r["domain"]}
    return sorted(seen.values(), key=lambda s: s["name"])


def _syllabus_rows(conn: sqlite3.Connection, bank: int, person: str | None,
                   elective_id: int | None) -> list[sqlite3.Row]:
    person = _check_person(person)
    options = elective_options(conn, bank, person)
    if options and elective_id not in {o["id"] for o in options}:
        raise bad_request("请为该人员类别选择一个专业")
    if not options and elective_id is not None:
        raise bad_request("该人员类别没有专业自选")
    rows = [r for r in _subject_rows(conn, bank) if r["person_category"] == person]
    domain = next((r["domain"] for r in rows if r["subject_id"] == elective_id), None)
    picked = {elective_id} | {r["subject_id"] for r in rows if r["syllabus_kind"] == "elective"
                              and r["domain"] == domain and r["name"].endswith(GENERAL_SUFFIX)}
    return [r for r in rows if r["syllabus_kind"] == "core" or r["subject_id"] in picked]


def syllabus_files(conn, bank, person, elective_id) -> list[int]:
    return sorted({r["source_file_id"] for r in _syllabus_rows(conn, bank, person, elective_id)})


def syllabus_subject_ids(conn, bank, person, elective_id) -> list[int]:
    return sorted({r["subject_id"] for r in _syllabus_rows(conn, bank, person, elective_id)})


def subject_files(conn: sqlite3.Connection, bank: int, subject_ids: list[int],
                  person: str | None = None) -> list[int]:
    """科目对应的工作表。指定人员且该科目在其目录下有表时，只取该人员版本。"""
    wanted = set(subject_ids)
    by_subject: dict[int, list[sqlite3.Row]] = defaultdict(list)
    for r in _subject_rows(conn, bank):
        if r["subject_id"] in wanted:
            by_subject[r["subject_id"]].append(r)
    if set(by_subject) != wanted:
        raise bad_request("科目不存在或不属于当前题库")
    files = set()
    for rows in by_subject.values():
        own = [r for r in rows if person and r["person_category"] == person]
        files.update(r["source_file_id"] for r in (own or rows))
    return sorted(files)


# ───────────────────────── 目录 ─────────────────────────

def catalog(conn: sqlite3.Connection, user, bank: int) -> dict:
    """科目目录：题量、题型构成、保命题数、各人员版本题量，以及本人练习进度（按每题最近一次作答）。"""
    subjects = {r["id"]: {"id": r["id"], "name": r["name"], "category": r["category"], "domain": r["domain"],
                          "sort_order": r["sort_order"]}
                for r in conn.execute("SELECT * FROM subjects WHERE bank_version_id = ?", (bank,))}
    ids: dict[int, set] = defaultdict(set)
    person_ids: dict[tuple, set] = defaultdict(set)
    person_kind: dict[tuple, str] = {}
    meta: dict[str, tuple] = {}
    for r in conn.execute(
            "SELECT ss.subject_id, ss.person_category, ss.syllabus_kind, qv.stable_id, qv.qtype, qv.is_protected "
            "FROM subject_sources ss JOIN subjects s ON s.id = ss.subject_id "
            "JOIN question_sources qs ON qs.source_file_id = ss.source_file_id "
            "JOIN question_versions qv ON qv.bank_version_id = qs.bank_version_id "
            "AND qv.stable_id = qs.stable_id AND qv.retired = 0 WHERE s.bank_version_id = ?", (bank,)):
        sid, person = r["subject_id"], r["person_category"]
        ids[sid].add(r["stable_id"])
        meta[r["stable_id"]] = (r["qtype"], r["is_protected"])
        if person:
            person_ids[(sid, person)].add(r["stable_id"])
            # 同一人员目录里既有必学又有自选时，按必学计
            if person_kind.get((sid, person)) != "core":
                person_kind[(sid, person)] = r["syllabus_kind"]
    latest = {r["stable_id"]: r["is_correct"] for r in conn.execute(
        "SELECT stable_id, is_correct FROM practice_records WHERE user_id = ? AND bank_version_id = ? ORDER BY id",
        (user["id"], bank))}
    out = []
    for sid, s in subjects.items():
        qs = ids.get(sid)
        if not qs:
            continue
        def progress(pool: set) -> dict:
            done = pool & latest.keys()
            return {"practiced": len(done), "correct": sum(1 for q in done if latest[q] == 1)}

        s.update({
            "total": len(qs),
            "types": {t: sum(1 for q in qs if meta[q][0] == t) for t in QTYPES},
            "protected": sum(1 for q in qs if meta[q][1]),
            "persons": [{"person_category": p, "count": len(person_ids[(sid, p)]), "kind": person_kind[(sid, p)],
                         **progress(person_ids[(sid, p)])}
                        for p in PERSON_CATEGORIES if (sid, p) in person_ids],
            **progress(qs),
        })
        out.append(s)
    out.sort(key=lambda s: (s["sort_order"], -s["total"], s["name"]))
    categories: dict[str, dict] = {}
    for s in out:
        c = categories.setdefault(s["category"], {"name": s["category"], "order": s["sort_order"], "count": 0})
        c["count"] += 1
    profile = get_profile(conn, user, bank)
    syllabus = None
    if profile:
        try:
            syllabus = syllabus_subject_ids(conn, bank, profile["person_category"], profile["elective_subject_id"])
        except ApiError:  # 方向已失效（如题库重导后专业变化）时不阻断目录，前端引导重新选择
            syllabus = None
    return {"bank_id": bank, "categories": sorted(categories.values(), key=lambda c: c["order"]),
            "subjects": out, "profile": profile, "syllabus_subject_ids": syllabus}


# ───────────────────────── 我的方向 ─────────────────────────

def get_profile(conn: sqlite3.Connection, user, bank: int) -> dict | None:
    row = conn.execute(
        "SELECT person_category, elective_subject_id, updated_at FROM user_study_profiles "
        "WHERE user_id = ? AND bank_version_id = ?", (user["id"], bank)).fetchone()
    return dict(row) if row else None


def profile_options(conn: sqlite3.Connection, bank: int) -> list[dict]:
    return [{"person_category": p, "electives": elective_options(conn, bank, p)} for p in PERSON_CATEGORIES]


def save_profile(conn: sqlite3.Connection, user, bank: int, person: str | None, elective_id: int | None) -> dict:
    _syllabus_rows(conn, bank, person, elective_id)  # 校验人员类别与专业组合
    with write_tx(conn):
        conn.execute(
            "INSERT INTO user_study_profiles (user_id, bank_version_id, person_category, elective_subject_id, "
            "updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(user_id, bank_version_id) DO UPDATE SET "
            "person_category = excluded.person_category, elective_subject_id = excluded.elective_subject_id, "
            "updated_at = excluded.updated_at",
            (user["id"], bank, person, elective_id, now_iso()))
    return get_profile(conn, user, bank)
