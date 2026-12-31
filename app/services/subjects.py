"""题库文件与考试范围。

题库文件 = 源工作表按「编号-名称」（文件名去扩展名）合并：人员目录里的文件与「题库终稿」同名文件题目相同，
合为一个；同名不同号（如 4/5 号《新安全生产法》）是不同人员版本，分开。根目录的保命题汇总不单列。
分类见 fixtures/subject_catalog.yaml，只作标签。

原安规范围 = 人员目录直属文件（必考）+ 该目录「专业自选」里所选专业代码的文件。
外包学习范围按科目取来源，正式考试仍通过 scope_files 取人员目录。
"""
from __future__ import annotations

import json
import math
import re
import sqlite3
from collections import Counter, defaultdict
from functools import lru_cache
from pathlib import PurePosixPath

import yaml

from app.config import SUBJECT_CATALOG_YAML
from app.models import PERSON_CATEGORIES, QTYPES
from app.services import cache
from app.services.db import write_tx
from app.services.errors import ApiError, bad_request
from app.services.util import now_iso

_CODE = re.compile(r"^([0-9A-Z]+(?:-[0-9]+)?)-(.+)$")
ELECTIVE_DIR = "专业自选"


# ───────────────────────── 题库文件推导与同步 ─────────────────────────

@lru_cache(maxsize=1)
def _categories() -> list[dict]:
    data = yaml.safe_load(SUBJECT_CATALOG_YAML.read_text(encoding="utf-8"))
    return [{**c, "patterns": [re.compile(p) for p in c.get("match", [])]} for c in data["categories"]]


def split_name(name: str) -> tuple[str | None, str]:
    """「30-4-配电安规-配电带电专业」→ ("30-4", "配电安规-配电带电专业")。"""
    m = _CODE.match(name)
    return (m.group(1), m.group(2)) if m else (None, name)


def classify(title: str) -> tuple[str, str | None, int]:
    """返回 (分类, 领域, 展示顺序)。"""
    categories = _categories()
    hit = next((c for c in categories if any(p.search(title) for p in c["patterns"])), None) \
        or next(c for c in categories if c.get("default"))
    domain = title.split("-", 1)[0] if hit.get("domain") else None
    return hit["name"], domain, int(hit["order"])


def placement(rel_path: str) -> tuple[str | None, str | None]:
    """源文件在哪个人员目录、属于必考（core）还是专业自选（elective）；不在人员目录下则都为 None。"""
    parts = PurePosixPath(rel_path).parts
    if len(parts) < 2 or parts[0] not in PERSON_CATEGORIES:
        return None, None
    elective = any(p.startswith(ELECTIVE_DIR) for p in parts[1:-1])
    return parts[0], "elective" if elective else "core"


def sync_subjects(conn: sqlite3.Connection, bank: int) -> int:
    """幂等：按当前规则重建该题库的文件归属。只处理子目录里有题目的工作表。调用方负责事务。"""
    files = conn.execute(
        "SELECT sf.id, sf.rel_path FROM source_files sf WHERE sf.bank_version_id = ? "
        "AND EXISTS (SELECT 1 FROM question_sources qs WHERE qs.source_file_id = sf.id)", (bank,)).fetchall()
    root = [f["id"] for f in files if "/" not in f["rel_path"]]
    conn.execute("DELETE FROM subject_sources WHERE source_file_id IN (SELECT value FROM json_each(?))",
                 (json.dumps(root),))
    files = [f for f in files if "/" in f["rel_path"]]
    for f in files:
        name = PurePosixPath(f["rel_path"]).stem
        category, domain, order = classify(split_name(name)[1])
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
    cache.invalidate(bank)
    return len(files)


def _static_bank(conn: sqlite3.Connection, bank: int) -> dict:
    """缓存与用户无关的题库科目结构、源文件→题目映射及人员自选专业列表。"""
    fp = cache.bank_fingerprint(conn, bank)

    def _load() -> dict:
        subj_qids: dict[int, set[str]] = defaultdict(set)
        file_qids: dict[int, set[str]] = defaultdict(set)
        qtype_of: dict[str, str] = {}
        protected_qids: set[str] = set()
        outline_of: dict[str, str] = {}
        for r in conn.execute(
            "SELECT ss.subject_id, qs.source_file_id, qv.stable_id, qv.qtype, qv.is_protected, qv.outline_l1 "
            "FROM subject_sources ss "
            "JOIN subjects s ON s.id = ss.subject_id "
            "JOIN question_sources qs ON qs.source_file_id = ss.source_file_id AND qs.bank_version_id = s.bank_version_id "
            "JOIN question_versions qv ON qv.bank_version_id = qs.bank_version_id "
            "AND qv.stable_id = qs.stable_id AND qv.retired = 0 "
            "WHERE s.bank_version_id = ?",
            (bank,),
        ):
            sid = r["stable_id"]
            subj_qids[r["subject_id"]].add(sid)
            file_qids[r["source_file_id"]].add(sid)
            if sid not in qtype_of:
                qtype_of[sid] = r["qtype"]
                if r["is_protected"]:
                    protected_qids.add(sid)
                if r["outline_l1"]:
                    outline_of[sid] = r["outline_l1"]

        file_meta: dict[int, tuple[int, str | None]] = {}
        for r in conn.execute(
            "SELECT ss.source_file_id, ss.subject_id, ss.syllabus_kind "
            "FROM subject_sources ss JOIN subjects s ON s.id = ss.subject_id "
            "WHERE s.bank_version_id = ?",
            (bank,),
        ):
            file_meta[r["source_file_id"]] = (r["subject_id"], r["syllabus_kind"])

        subjects_list = []
        outsourcing = []
        for r in conn.execute("SELECT * FROM subjects WHERE bank_version_id = ?", (bank,)):
            qs = subj_qids.get(r["id"])
            if not qs:
                continue
            code, title = split_name(r["name"])
            qset = frozenset(qs)
            if r["category"].startswith("外包·"):
                role = title.split("-", 1)[0] if "-" in title else None
                outsourcing.append({"id": r["id"], "name": title, "role": role,
                                    "total": len(qset), "order": r["sort_order"]})
            outlines = Counter(outline_of[q] for q in qset if q in outline_of)
            type_counts = Counter(qtype_of[q] for q in qset)
            subjects_list.append({
                "id": r["id"],
                "code": code,
                "name": title,
                "category": r["category"],
                "domain": r["domain"],
                "total": len(qset),
                "types": {t: type_counts.get(t, 0) for t in QTYPES},
                "protected": len(qset & protected_qids),
                "outlines": outlines.most_common() if len(outlines) > 1 else [],
                "qids": qset,
            })
        subjects_list.sort(key=lambda s: (_code_key(s["code"]), s["name"]))

        person_specs: dict[str, list[dict]] = {p: [] for p in PERSON_CATEGORIES}
        for r in conn.execute(
            "SELECT DISTINCT ss.person_category, sp.code, sp.name, sp.outline_l1 AS domain, sp.is_general, sp.sort_order "
            "FROM subject_sources ss JOIN source_files sf ON sf.id = ss.source_file_id "
            "JOIN specialties sp ON sp.code = sf.specialty_code "
            "WHERE sf.bank_version_id = ? AND ss.syllabus_kind = 'elective' AND ss.person_category IS NOT NULL "
            "ORDER BY sp.sort_order",
            (bank,),
        ):
            person_specs.setdefault(r["person_category"], []).append({
                "code": r["code"],
                "name": r["name"],
                "domain": r["domain"],
                "is_general": r["is_general"],
                "sort_order": r["sort_order"],
            })

        return {
            "subjects": subjects_list,
            "outsourcing": sorted(outsourcing, key=lambda s: (s["order"], s["name"])),
            "file_qids": {fid: frozenset(s) for fid, s in file_qids.items()},
            "file_meta": file_meta,
            "qtype_of": qtype_of,
            "protected_qids": frozenset(protected_qids),
            "person_specs": person_specs,
        }

    return cache.get_or_load("subjects_static", bank, fp, _load)


# ───────────────────────── 考试范围 ─────────────────────────

def _check_person(person: str | None) -> str:
    if person not in PERSON_CATEGORIES:
        raise bad_request("请选择有效的人员类别")
    return person


def _person_specialties(conn: sqlite3.Connection, bank: int, person: str) -> list[dict]:
    """该人员目录「专业自选」里出现的专业（含各领域通用部分）。"""
    return list(_static_bank(conn, bank)["person_specs"].get(person, ()))


def elective_options(conn: sqlite3.Connection, bank: int, person: str) -> list[dict]:
    """可选子专业（不含通用部分，通用部分随所选子专业自动纳入）。"""
    return [{"code": s["code"], "name": s["name"], "domain": s["domain"]}
            for s in _person_specialties(conn, bank, person) if not s["is_general"]]


def profile_specialties(conn: sqlite3.Connection, bank: int, person: str | None,
                        specialty_code: str | None) -> list[str]:
    """校验「人员 + 子专业」，返回范围内的专业代码：子专业 + 同领域通用部分。"""
    person = _check_person(person)
    specs = _person_specialties(conn, bank, person)
    pick = next((s for s in specs if s["code"] == specialty_code and not s["is_general"]), None)
    if not any(not s["is_general"] for s in specs):
        if specialty_code is not None:
            raise bad_request("该人员类别没有专业自选")
        return []
    if pick is None:
        raise bad_request("请为该人员类别选择一个专业")
    return [pick["code"]] + [s["code"] for s in specs if s["is_general"] and s["domain"] == pick["domain"]]


def scope_files(conn: sqlite3.Connection, bank: int, person: str, specialty_codes: list[str]) -> list[int]:
    """范围内的工作表：人员目录直属文件 + 该目录「专业自选」里专业代码在 specialty_codes 中的文件。"""
    return [r[0] for r in conn.execute(
        "SELECT ss.source_file_id FROM subject_sources ss JOIN source_files sf ON sf.id = ss.source_file_id "
        "WHERE sf.bank_version_id = ? AND ss.person_category = ? AND (ss.syllabus_kind = 'core' "
        "OR sf.specialty_code IN (SELECT value FROM json_each(?))) ORDER BY ss.source_file_id",
        (bank, person, json.dumps(specialty_codes)))]


def exam_scope(conn: sqlite3.Connection, bank: int, person: str | None, specialty_code: str | None) -> list[int]:
    """「我的方向」对应的考试范围（工作表 id）。"""
    return scope_files(conn, bank, person, profile_specialties(conn, bank, person, specialty_code))


def subject_ids_of(conn: sqlite3.Connection, file_ids: list[int]) -> list[int]:
    return [r[0] for r in conn.execute(
        "SELECT DISTINCT subject_id FROM subject_sources WHERE source_file_id IN (SELECT value FROM json_each(?)) "
        "ORDER BY subject_id", (json.dumps(file_ids),))]


def subject_files(conn: sqlite3.Connection, bank: int, subject_ids: list[int]) -> list[int]:
    """题库文件对应的全部工作表（同一文件在各目录的副本题目相同）。"""
    rows = conn.execute(
        "SELECT ss.subject_id, ss.source_file_id FROM subject_sources ss JOIN subjects s ON s.id = ss.subject_id "
        "WHERE s.bank_version_id = ? AND ss.subject_id IN (SELECT value FROM json_each(?))",
        (bank, json.dumps(subject_ids))).fetchall()
    if {r["subject_id"] for r in rows} != set(subject_ids):
        raise bad_request("题库文件不存在或不属于当前题库")
    return sorted({r["source_file_id"] for r in rows})


def _scope_summary_from_files(static: dict, files: list[int]) -> tuple[dict, set[str], set[int], dict[int, str | None]]:
    file_qids = static["file_qids"]
    file_meta = static["file_meta"]
    qtype_of = static["qtype_of"]
    scope_qids: set[str] = set()
    scope_subject_ids: set[int] = set()
    kinds: dict[int, str | None] = {}
    for fid in files:
        qs = file_qids.get(fid)
        if qs:
            scope_qids.update(qs)
        meta = file_meta.get(fid)
        if meta:
            sid, kind = meta
            scope_subject_ids.add(sid)
            # core 优先于 elective（与原 ORDER BY syllabus_kind DESC 行为一致：elective 在前，core 覆盖在后）
            if sid not in kinds or kind == "core":
                kinds[sid] = kind
    type_counts = Counter(qtype_of[q] for q in scope_qids if q in qtype_of)
    summary = {
        "file_count": len(scope_subject_ids),
        "question_count": len(scope_qids),
        "types": {t: type_counts.get(t, 0) for t in QTYPES},
    }
    return summary, scope_qids, scope_subject_ids, kinds


def outsourcing_options(conn: sqlite3.Connection, bank: int) -> list[dict]:
    return _static_bank(conn, bank)["outsourcing"]


def _outsourcing_ids(conn: sqlite3.Connection, bank: int, role: str, names: list[str]) -> list[int]:
    options = outsourcing_options(conn, bank)
    if not role or not any(s["role"] == role for s in options):
        raise bad_request("请选择有效的外包岗位")
    selected = set(names)
    ids = [s["id"] for s in options if s["name"] in selected and s["role"] in (role, None)]
    if not ids or len(ids) != len(selected):
        raise bad_request("请至少选择一个当前岗位的科目或公共题库")
    return ids


def scope_summary(conn: sqlite3.Connection, bank: int, person: str | None, specialty_code: str | None,
                  *, outsourcing_role: str | None = None, subject_names: list[str] | None = None) -> dict:
    """范围摘要：题库文件数、去重题数与题型构成（命中静态缓存，无需重扫全库）。"""
    if outsourcing_role is not None:
        ids = _outsourcing_ids(conn, bank, outsourcing_role, subject_names or [])
        files = subject_files(conn, bank, ids)
    else:
        files = exam_scope(conn, bank, person, specialty_code)
    static = _static_bank(conn, bank)
    summary, _, _, _ = _scope_summary_from_files(static, files)
    return summary


# ───────────────────────── 目录 ─────────────────────────

def _code_key(code: str | None) -> tuple:
    """按编号自然排序：数字在前（30-4 排在 30-10 前），X/Y/Z 在后。"""
    parts = (code or "~").split("-")
    return tuple((0, int(p), "") if p.isdigit() else (1, 0, p) for p in parts)


def catalog(conn: sqlite3.Connection, user, bank: int) -> dict:
    """题库文件目录：静态结构走进程内缓存，仅按索引查询本人最新作答与错题集，并一并返回范围内快速练习计数。"""
    static = _static_bank(conn, bank)
    # SQLite 针对单列聚合 MAX(id) 保证同行 is_correct 取自最大 id 记录。
    latest = {
        r["stable_id"]: r["is_correct"]
        for r in conn.execute(
            "SELECT stable_id, is_correct, MAX(id) FROM practice_records "
            "WHERE user_id = ? AND bank_version_id = ? GROUP BY stable_id",
            (user["id"], bank),
        )
    }
    latest_keys = latest.keys()
    profile = get_profile(conn, user, bank)
    files, scope_ids, kinds, summary, quick_counts = None, set(), {}, None, None
    if profile:
        try:
            external = profile.get("outsourcing")
            if external and external["active"]:
                if external["subject_ids"]:
                    files = subject_files(conn, bank, external["subject_ids"])
            else:
                files = exam_scope(conn, bank, profile["person_category"], profile["specialty_code"])
        except ApiError:  # 方向已失效（如题库重导后专业变化）时不阻断目录，前端引导重新选择
            files = None
    if files is not None:
        summary, scope_qids, scope_ids, kinds = _scope_summary_from_files(static, files)
        summary["practiced"] = len(scope_qids & latest_keys)
        wrong_qids = {
            r[0]
            for r in conn.execute(
                "SELECT stable_id FROM wrong_book WHERE user_id = ?",
                (user["id"],),
            )
        }
        quick_counts = {
            "wrong": len(scope_qids & wrong_qids),
            "protected": len(scope_qids & static["protected_qids"]),
            "unpracticed": len(scope_qids - latest_keys),
        }

    out = []
    for s in static["subjects"]:
        qs = s["qids"]
        done = qs & latest_keys
        out.append({
            "id": s["id"],
            "code": s["code"],
            "name": s["name"],
            "category": s["category"],
            "domain": s["domain"],
            "total": s["total"],
            "types": s["types"],
            "protected": s["protected"],
            "outlines": s["outlines"],
            "in_scope": s["id"] in scope_ids,
            "kind": kinds.get(s["id"]),
            "practiced": len(done),
            "correct": sum(1 for q in done if latest[q] == 1),
        })
    if summary is not None:
        summary["legend"] = _scope_legend(static["subjects"], scope_ids, scope_qids, latest)
    return {
        "bank_id": bank,
        "subjects": out,
        "profile": profile,
        "scope": summary,
        "quick_counts": quick_counts,
    }


def _subject_state(total: int, practiced: int, correct: int) -> str:
    """与前端 static/components/progress.js 的 progressState 同一判定：weak / doing / finished / done。"""
    practiced = min(practiced, total)
    accuracy = math.floor(correct / practiced * 100 + 0.5) if practiced else 0
    if accuracy < 70:
        return "weak"
    if practiced >= total:
        return "done" if accuracy >= 85 else "finished"
    return "doing"


def _scope_legend(subjects: list[dict], scope_ids: set[int], scope_qids: set[str], latest: dict) -> dict:
    """手机学习台图例：范围内每道题只算一次，四项相加等于范围总题数。
    已练的题按所在文件的状态归类，属于多个文件时依次看「正确率低于 70% → 练习中（含已练完）→ 已掌握」，取第一个符合的。"""
    rank = {"weak": 0, "doing": 1, "finished": 1, "done": 2}
    best: dict[str, int] = {}
    for s in subjects:
        if s["id"] not in scope_ids:
            continue
        done = s["qids"] & latest.keys()  # 文件状态按整个文件算，与目录里该文件的进度一致
        mine = done & scope_qids
        if not mine:
            continue
        r = rank[_subject_state(s["total"], len(done), sum(1 for q in done if latest[q] == 1))]
        for q in mine:
            if r < best.get(q, 3):
                best[q] = r
    counts = Counter(best.values())
    practiced = len(scope_qids & latest.keys())
    return {"weak": counts[0], "doing": counts[1] + (practiced - len(best)), "done": counts[2],
            "todo": len(scope_qids) - practiced}


# ───────────────────────── 我的方向 ─────────────────────────

def get_profile(conn: sqlite3.Connection, user, bank: int) -> dict | None:
    row = conn.execute(
        "SELECT person_category, specialty_code, updated_at FROM user_study_profiles "
        "WHERE user_id = ? AND bank_version_id = ?", (user["id"], bank)).fetchone()
    external = conn.execute(
        "SELECT role, subject_names_json, active, updated_at FROM user_outsourcing_profiles "
        "WHERE user_id = ? AND bank_version_id = ?", (user["id"], bank)).fetchone()
    if not external:
        return dict(row) if row else None
    profile = dict(row) if row else {"person_category": None, "specialty_code": None}
    names = json.loads(external["subject_names_json"])
    try:
        ids = _outsourcing_ids(conn, bank, external["role"], names)
    except ApiError:  # 撤回题库后保留档案，目录引导重选，重新导入后可恢复。
        ids = []
    if external["active"]:
        profile["updated_at"] = external["updated_at"]
    profile["outsourcing"] = {"active": bool(external["active"]), "role": external["role"],
                              "subject_names": names, "subject_ids": ids}
    return profile


def profile_options(conn: sqlite3.Connection, bank: int) -> list[dict]:
    return [{"person_category": p, "electives": elective_options(conn, bank, p)} for p in PERSON_CATEGORIES]


def save_profile(conn: sqlite3.Connection, user, bank: int, person: str | None, specialty_code: str | None,
                 *, outsourcing_role: str | None = None, subject_names: list[str] | None = None) -> dict:
    if (outsourcing_role is not None and (person or specialty_code)) or (subject_names and outsourcing_role is None):
        raise bad_request("请单独选择原安规或外包安规题库")
    with write_tx(conn):
        if outsourcing_role is not None:
            names = list(dict.fromkeys(subject_names or []))
            _outsourcing_ids(conn, bank, outsourcing_role, names)
            conn.execute(
                "INSERT INTO user_outsourcing_profiles (user_id, bank_version_id, role, subject_names_json, "
                "active, updated_at) VALUES (?, ?, ?, ?, 1, ?) ON CONFLICT(user_id, bank_version_id) DO UPDATE SET "
                "role = excluded.role, subject_names_json = excluded.subject_names_json, active = 1, "
                "updated_at = excluded.updated_at",
                (user["id"], bank, outsourcing_role, json.dumps(names, ensure_ascii=False), now_iso()))
        else:
            profile_specialties(conn, bank, person, specialty_code)
            conn.execute(
                "INSERT INTO user_study_profiles (user_id, bank_version_id, person_category, specialty_code, "
                "updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(user_id, bank_version_id) DO UPDATE SET "
                "person_category = excluded.person_category, specialty_code = excluded.specialty_code, "
                "updated_at = excluded.updated_at",
                (user["id"], bank, person, specialty_code, now_iso()))
            conn.execute("UPDATE user_outsourcing_profiles SET active = 0 WHERE user_id = ? AND bank_version_id = ?",
                         (user["id"], bank))
        return get_profile(conn, user, bank)
