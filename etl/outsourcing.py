"""外包安规按科目追加到启用版本。只给共用题增加来源，回退保留题目身份和历史版本。"""
from __future__ import annotations

import hashlib
import json
import re
import sqlite3
import unicodedata
from collections import defaultdict
from contextlib import closing, nullcontext
from dataclasses import dataclass
from pathlib import Path

from openpyxl import load_workbook

from app.db import connect
from app.models import BANK_ACTIVE, JUDGE_DEFAULT_OPTIONS, QTYPE_JUDGE
from app.services import audit, subjects
from app.services.db import write_tx
from app.services.util import json_dumps, now_iso
from etl import normalize as N

_PREFIX = re.compile(
    r"^(?:依据|根据|按照)[^，,。；]{1,70}?(?:安规|规程|规定|标准|办法|规范|》|条例|制度|细则|要求|导则|法)[^，,。；]{0,30}?[，,]"
)
_DOMAINS = {"配电专业-配电专业": "配电安规", "配电专业-输电专业": "线路安规", "变电专业-变电专业": "变电安规"}
_FILES = "SELECT id FROM source_files WHERE bank_version_id = ? AND rel_path LIKE '外包安规/%'"


@dataclass
class Row:
    sheet: str
    number: int
    subject: str
    major: str
    detail: str
    code: str
    qtype: str
    stem: str
    options: dict[str, str]
    answer: str
    answer_raw: str


def _text(cell) -> str:
    if isinstance(cell.value, (int, float)) and '%' in cell.number_format:
        return f"{cell.value:.0%}"
    return N.cell_text(cell.value)


def _read(path: Path):
    groups = defaultdict(list)
    sources = defaultdict(list)
    corrected = set()
    with closing(load_workbook(path, read_only=True, data_only=True)) as book:
        for sheet in book:
            rows = sheet.iter_rows()
            headers = [N.cell_text(c.value) for c in next(rows, ())]
            if '考题内容' not in headers:
                continue
            for number, cells in enumerate(rows, 2):
                values = {name: _text(c) for name, c in zip(headers, cells)}
                stem = values['考题内容']
                if not stem:
                    continue
                major = values['专业']
                detail = values.get('细分专业', '')
                if sheet.title in ('隐患题库', '外包巡检'):
                    subject = sheet.title
                else:
                    subject = values['岗位'] + '-' + (detail or major.rsplit('-', 1)[-1])
                qtype = N.norm_qtype(values['题目类型'])
                if not qtype:
                    raise ValueError(f"{sheet.title} 第 {number} 行题型无效：{values['题目类型']}")
                raw = values['正确答案']
                answer = N.norm_answer(raw, qtype)
                original = qtype, answer
                # 出题表内有两组冲突，保留原始答案供回查。
                compact = N.squash(stem)
                if compact.startswith('在超过2.0m深的基坑内作业时'):
                    answer = 'B'
                if compact == '交叉施工作业区应合理布置安全隔离设施和安全警示标志。':
                    qtype = QTYPE_JUDGE
                options = {k: values['选项' + k] for k in 'ABCDEF' if values['选项' + k]}
                if qtype == QTYPE_JUDGE and not options:
                    options = JUDGE_DEFAULT_OPTIONS
                sid = N.make_stable_id(*N.identity_input(stem, options))
                if original != (qtype, answer):
                    corrected.add(sid)
                groups[sid].append(Row(sheet.title, number, subject, major, detail, values['考试编号'],
                                       qtype, stem, options, answer, raw))
                sources[(sheet.title, subject)].append(sid)
    if not groups:
        raise ValueError('没有读取到外包题目')
    return groups, sources, len(corrected)


def _normalize(text: str) -> str:
    text = N.squash(unicodedata.normalize('NFKC', text))
    # 数字间的标点有含义，例如 1.5、1-2、30:2。
    return ''.join(ch for i, ch in enumerate(text) if not unicodedata.category(ch).startswith('P')
                   or (0 < i < len(text) - 1 and text[i - 1].isdigit() and text[i + 1].isdigit()))


def _key(qtype, stem, options, answer):
    body = _PREFIX.sub('', N.squash(stem), count=1)
    return qtype, _normalize(body), tuple((k, _normalize(v)) for k, v in sorted(options.items())), answer


def _match(conn, bank, groups):
    by_id = {}
    by_key = defaultdict(list)
    for old in conn.execute(
        "SELECT id,stable_id,qtype,stem,options,answer,outline_l1 FROM question_versions "
        "WHERE bank_version_id=? AND retired=0 ORDER BY id", (bank,)
    ):
        by_id[old['stable_id']] = old
        key = _key(old['qtype'], old['stem'], json.loads(old['options']), old['answer'])
        by_key[key].append(old)

    shared = {}
    multiple = set()
    conflicts = []
    for sid, rows in groups.items():
        first = rows[0]
        variants = {(r.qtype, r.answer) for r in rows}
        exact = by_id.get(sid)
        if exact:
            variants.add((exact['qtype'], exact['answer']))
        if len(variants) > 1:
            details = [f'{r.sheet} 第 {r.number} 行 {r.qtype} {r.answer}' for r in rows]
            if exact:
                details.append(f"旧题版本 {exact['id']} {exact['qtype']} {exact['answer']}")
            conflicts.append(f"{sid} {first.stem}：{'，'.join(details)}")
            continue
        candidates = by_key.get(_key(first.qtype, first.stem, first.options, first.answer), ())
        if len(candidates) > 1:
            multiple.add(sid)
        if exact:
            shared[sid] = sid
        elif candidates:
            # 同一身份可来自多个专业。候选已按版本行 id 升序，优先匹配任何一个对应领域。
            domains = {_DOMAINS[r.major] for r in rows if r.major in _DOMAINS}
            choice = next((q for q in candidates if q['outline_l1'] in domains), candidates[0])
            shared[sid] = choice['stable_id']
    if conflicts:
        raise ValueError('题型或答案冲突，停止导入：\n' + '\n'.join(conflicts))
    return shared, multiple


def _summary(groups, sources, corrected, shared, multiple):
    def counts(ids):
        unique = set(ids)
        return dict(rows=len(ids), identities=len(unique), shared=len(unique.intersection(shared)),
                    multiple=len(unique & multiple), questions=len({shared.get(s, s) for s in unique}))

    subjects_count = {name: counts(ids) for (_, name), ids in sources.items()}
    distribution = {}
    both = []
    for role in ('工作负责人', '一般人员'):
        ids = [sid for sid, rows in groups.items() for r in rows
               if r.sheet == role and r.major == '配电专业-配电专业']
        distribution[role] = counts(ids)
        both.extend(ids)
    distribution['两岗并集'] = counts(both)
    return dict(rows=sum(map(len, groups.values())), identities=len(groups), corrected_groups=corrected,
                shared=len(shared), strict=sum(sid == target for sid, target in shared.items()),
                distinct_shared=len(set(shared.values())), multiple=len(multiple),
                new_versions=len(groups) - len(shared), sources=len(sources),
                source_links=sum(item['questions'] for item in subjects_count.values()),
                distribution=distribution, subjects=subjects_count)


def _append(conn, bank, version, groups, sources, shared, stats, digest, at):
    files = {}
    for (sheet, subject), ids in sources.items():
        files[subject] = conn.execute(
            "INSERT INTO source_files (bank_version_id,rel_path,sheet,md5,real_format,header_row,header_variant,"
            "row_count,question_count) VALUES (?,?,?,?,'ooxml',1,'outsourcing',?,?) "
            "ON CONFLICT(bank_version_id,rel_path,sheet) DO UPDATE SET md5=excluded.md5,"
            "row_count=excluded.row_count,question_count=excluded.question_count RETURNING id",
            (bank, f'外包安规/{sheet}/{subject}.xlsx', sheet, digest, len(ids), stats['subjects'][subject]['questions']),
        ).fetchone()[0]

    for sid, rows in groups.items():
        if sid in shared:
            continue
        r = rows[0]
        identity = N.identity_input(r.stem, r.options)
        conn.execute(
            "INSERT OR IGNORE INTO questions (stable_id,canonical_stem,canonical_options,content_hash,"
            "first_seen_version,created_at) VALUES (?,?,?,?,?,?)",
            (sid, *identity, N.make_content_hash(*identity), version, at))
        content = json_dumps(dict(qtype=r.qtype, stem=r.stem, options=r.options, answer=r.answer))
        conn.execute(
            "INSERT INTO question_versions (bank_version_id,stable_id,source_file_id,source_row,outline_l1,"
            "outline_l2,qtype,stem,options,answer,answer_raw,score,score_rule,code_id,is_protected,is_required,"
            "auto_gradable,occurrence_count,version_hash,created_at) "
            "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'default_empty',?,0,0,1,?,?,?)",
            (bank, sid, files[r.subject], r.number, r.major, r.detail, r.qtype, r.stem, N.options_json(r.options),
             r.answer, r.answer_raw, N.DEFAULT_SCORE[r.qtype], r.code, len(rows), hashlib.sha1(content.encode()).hexdigest(), at))
    conn.executemany(
        "INSERT OR IGNORE INTO question_sources (bank_version_id,stable_id,source_file_id) VALUES (?,?,?)",
        ((bank, shared.get(sid, sid), files[name]) for (_, name), ids in sources.items() for sid in ids))
    subjects.sync_subjects(conn, bank)
    audit.log(conn, 'etl', 'bank.outsourcing.append', f'bank_versions:{bank}', after=stats, at=at)


def _rollback(conn, bank, at):
    retired = [r[0] for r in conn.execute(
        "UPDATE question_versions SET retired=1,retired_at=?,retire_reason='outsourcing_rollback' "
        f"WHERE bank_version_id=? AND retired=0 AND source_file_id IN ({_FILES}) RETURNING stable_id",
        (at, bank, bank))]
    links = conn.execute(f"DELETE FROM question_sources WHERE source_file_id IN ({_FILES})", (bank,))
    removed = conn.execute(f"DELETE FROM subject_sources WHERE source_file_id IN ({_FILES})", (bank,))
    wrong = conn.execute(
        "DELETE FROM wrong_book WHERE bank_version_id=? AND stable_id IN (SELECT value FROM json_each(?))",
        (bank, json_dumps(retired)))
    stats = dict(retired=len(retired), source_links=links.rowcount, subjects=removed.rowcount, wrong=wrong.rowcount)
    audit.log(conn, 'etl', 'bank.outsourcing.rollback', f'bank_versions:{bank}', after=stats, at=at)
    return stats


def run(db: Path, version: str, xlsx: Path | None, *, load: bool, rollback: bool) -> dict:
    if not rollback:
        groups, sources, corrected = _read(xlsx)
        digest = hashlib.md5(xlsx.read_bytes()).hexdigest()
    write = load or rollback
    connection = connect(db) if write else sqlite3.connect(db.resolve().as_uri() + '?mode=ro', uri=True)
    with closing(connection) as conn, write_tx(conn) if write else nullcontext():
        conn.row_factory = sqlite3.Row
        row = conn.execute("SELECT id,status FROM bank_versions WHERE code=?", (version,)).fetchone()
        if not row or (not rollback and row['status'] != BANK_ACTIVE):
            raise ValueError(f'题库版本不存在或未启用：{version}')
        bank = row['id']
        if rollback:
            return _rollback(conn, bank, now_iso())
        if load and conn.execute(f"SELECT 1 FROM question_sources WHERE source_file_id IN ({_FILES}) LIMIT 1",
                                 (bank,)).fetchone():
            raise ValueError(f'{version} 已有外包题库来源，不能重复追加')
        shared, multiple = _match(conn, bank, groups)
        stats = _summary(groups, sources, corrected, shared, multiple)
        if load:
            _append(conn, bank, version, groups, sources, shared, stats, digest, now_iso())
        return stats
