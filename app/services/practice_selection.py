"""练习筛选：固定白名单 + 参数化查询，与考试授权无关。"""
from __future__ import annotations

import sqlite3
from typing import Any

from app.models import QTYPES
from app.services.errors import bad_request

TAG_TYPES = {"color_group": "颜色分组", "data_issue": "数据标记"}


def tag_facets(conn: sqlite3.Connection, bank: int) -> list[dict]:
    items = [{"code": "protected", "name": "仅保命题"},
             {"code": "required", "name": "仅必答题"}]
    rows = conn.execute(
        "SELECT DISTINCT t.tag_type, t.tag_value FROM question_tags t "
        "JOIN question_versions q ON q.bank_version_id = t.bank_version_id "
        "AND q.stable_id = t.stable_id AND q.retired = 0 "
        "WHERE t.bank_version_id = ? AND t.tag_type IN ('color_group', 'data_issue') "
        "ORDER BY t.tag_type, t.tag_value", (bank,))
    items.extend({"code": r["tag_type"] + ":" + r["tag_value"],
                  "name": TAG_TYPES[r["tag_type"]] + "：" + r["tag_value"]} for r in rows)
    return items


def source_facets(conn: sqlite3.Connection, bank: int) -> list[dict]:
    return [dict(r) for r in conn.execute(
        "SELECT sf.id, sf.rel_path, sf.sheet, COUNT(DISTINCT q.stable_id) AS question_count "
        "FROM source_files sf JOIN question_sources qs ON qs.source_file_id = sf.id "
        "AND qs.bank_version_id = sf.bank_version_id "
        "JOIN question_versions q ON q.bank_version_id = qs.bank_version_id "
        "AND q.stable_id = qs.stable_id AND q.retired = 0 "
        "WHERE sf.bank_version_id = ? GROUP BY sf.id ORDER BY sf.rel_path, sf.sheet", (bank,))]


def specialty_facets(conn, bank):
    return [dict(r) for r in conn.execute(
        "SELECT DISTINCT t.tag_value AS code, COALESCE(s.name, t.tag_value) AS name "
        "FROM question_tags t JOIN question_versions q ON q.bank_version_id=t.bank_version_id "
        "AND q.stable_id=t.stable_id AND q.retired=0 LEFT JOIN specialties s ON s.code=t.tag_value "
        "WHERE t.bank_version_id=? AND t.tag_type='specialty' ORDER BY code", (bank,))]


def selection(conn: sqlite3.Connection, user, *, bank: int,
              person_category: str | None = None, specialty_code: str | None = None,
              qtype: str | None = None, qtypes: list[str] | None = None,
              source: str = "all", order: str = "sequence",
              tags: list[str] | None = None, source_file_ids: list[int] | None = None,
              specialty_codes: list[str] | None = None, scope_mode: str = "custom",
              subject_ids: list[int] | None = None, elective_subject_id: int | None = None):
    # 人员类别由用户选择，绝不读取当前用户授权。专业旧参数仍保持兼容。
    from app.models import PERSON_CATEGORIES
    from app.services import subjects
    if person_category and person_category not in PERSON_CATEGORIES:
        raise bad_request("无效人员类别")
    if scope_mode not in ("custom", "notice", "syllabus"):
        raise bad_request("无效选题方式")
    # syllabus：按人员大纲（必学 + 所选专业及其通用部分）；subject_ids：按科目，指定人员时取该人员版本。
    # 两者都解析成工作表集合，同时给出时取交集。此时人员类别只用于选版本，不再按人员标签过滤。
    subject_ids = list(dict.fromkeys(subject_ids or []))
    scoped_files = None
    if scope_mode == "syllabus":
        scoped_files = subjects.syllabus_files(conn, bank, person_category, elective_subject_id)
    if subject_ids:
        files = subjects.subject_files(conn, bank, subject_ids, person_category)
        scoped_files = files if scoped_files is None else sorted(set(scoped_files) & set(files))
    if scope_mode == "notice" and person_category not in ("重点人员", "一线人员"):
        raise bad_request("请先选择重点人员或一线人员")
    specialties = list(dict.fromkeys(specialty_codes or []))
    # 只在确有传值时才查目录校验，避免每次选题都多两条查询
    if specialties and not set(specialties) <= {s["code"] for s in specialty_facets(conn, bank)}:
        raise bad_request("无效专业")
    if order not in ("sequence", "random") or source not in ("all", "wrong", "unpracticed"):
        raise bad_request("无效的练习顺序或题目范围")
    # 多选题型取并集，同时兼容旧链接和接口的单题型参数。
    selected_qtypes = list(dict.fromkeys([*(qtypes or []), *([qtype] if qtype else [])]))
    if not set(selected_qtypes) <= set(QTYPES):
        raise bad_request("无效题型")
    tags = list(dict.fromkeys(tags or []))
    source_file_ids = list(dict.fromkeys(source_file_ids or []))
    if tags and not set(tags) <= {t["code"] for t in tag_facets(conn, bank)}:
        raise bad_request("无效标签")
    if source_file_ids:
        valid = {r[0] for r in conn.execute("SELECT id FROM source_files WHERE bank_version_id = ?", (bank,))}
        if not set(source_file_ids) <= valid:
            raise bad_request("来源不存在或不属于当前题库")
    sql = " FROM question_versions qv WHERE qv.bank_version_id = ? AND qv.retired = 0"
    params: list[Any] = [bank]
    if scope_mode == "notice":
        # 人员基础题库 + 该人员目录内选择的专业补充题，不能取交集漏题。
        sql += (" AND (EXISTS (SELECT 1 FROM question_tags t WHERE "
                "t.bank_version_id=qv.bank_version_id AND t.stable_id=qv.stable_id "
                "AND t.tag_type='person_scope' AND t.tag_value=?)")
        params.append(person_category)
        if specialties:
            marks = ",".join("?" for _ in specialties)
            prefix = person_category + "/"
            sql += (" OR EXISTS (SELECT 1 FROM question_sources qs JOIN source_files sf "
                    "ON sf.id=qs.source_file_id AND sf.bank_version_id=qs.bank_version_id "
                    "WHERE qs.bank_version_id=qv.bank_version_id AND qs.stable_id=qv.stable_id "
                    "AND substr(sf.rel_path,1,?)=? AND sf.specialty_code IN (" + marks + "))")
            params.extend([len(prefix), prefix, *specialties])
        sql += ")"
    elif person_category and scoped_files is None:
        sql += (" AND EXISTS (SELECT 1 FROM question_tags t WHERE "
                "t.bank_version_id = qv.bank_version_id AND t.stable_id = qv.stable_id "
                "AND t.tag_type = 'person_scope' AND t.tag_value = ?)")
        params.append(person_category)
    if scope_mode == "custom" and specialties:
        marks = ",".join("?" for _ in specialties)
        sql += (" AND EXISTS (SELECT 1 FROM question_tags t WHERE "
                "t.bank_version_id=qv.bank_version_id AND t.stable_id=qv.stable_id "
                "AND t.tag_type='specialty' AND t.tag_value IN (" + marks + "))")
        params.extend(specialties)
    for tag in tags:
        if tag in ("protected", "required"):
            sql += " AND qv.is_" + tag + " = 1"  # 固定白名单列名
        else:
            kind, value = tag.split(":", 1)
            sql += (" AND EXISTS (SELECT 1 FROM question_tags t WHERE "
                    "t.bank_version_id = qv.bank_version_id AND t.stable_id = qv.stable_id "
                    "AND t.tag_type = ? AND t.tag_value = ?)")
            params.extend([kind, value])
    if source_file_ids:
        sql += _in_sources(source_file_ids)
        params.extend(source_file_ids)
    if scoped_files is not None:
        sql += _in_sources(scoped_files) if scoped_files else " AND 0"  # 大纲与科目交集为空时无题
        params.extend(scoped_files)
    if selected_qtypes:
        marks = ",".join("?" for _ in selected_qtypes)
        sql += " AND qv.qtype IN (" + marks + ")"
        params.extend(selected_qtypes)
    if source == "wrong":
        sql += " AND EXISTS (SELECT 1 FROM wrong_book w WHERE w.user_id = ? AND w.stable_id = qv.stable_id)"
        params.append(user["id"])
    elif source == "unpracticed":
        sql += " AND NOT EXISTS (SELECT 1 FROM practice_records p WHERE p.user_id = ? AND p.stable_id = qv.stable_id)"
        params.append(user["id"])
    return sql, params


def _in_sources(file_ids: list[int]) -> str:
    """题目至少有一个来源落在给定工作表内（EXISTS，避免 JOIN 放大重复题）。"""
    return (" AND EXISTS (SELECT 1 FROM question_sources qs WHERE "
            "qs.bank_version_id = qv.bank_version_id AND qs.stable_id = qv.stable_id "
            "AND qs.source_file_id IN (" + ",".join("?" for _ in file_ids) + "))")


def matching_count(conn, sql, params) -> int:
    return conn.execute("SELECT COUNT(*)" + sql, params).fetchone()[0]
