"""「扣字眼」判断题：题干与解析（规程原文）的字符级对照。

只处理答案为「错误」的判断题。题干基本照抄原文、只改了几个字时，返回一串片段：
eq=相同，del=题干被改掉/多出的字，ins=原文的写法（题干漏掉或被替换前的字）。
解析不是原文改写（覆盖率低、差异多）时返回 None，前端只显示原解析。
阈值与 2026-11 版题库试跑一致：严格档约 766/1603 道，抽样 40 道全部标在错误点上。
"""
from __future__ import annotations

import re
from difflib import SequenceMatcher

from app.models import QTYPE_JUDGE

TRAP_TAG = "扣字眼"
MIN_COVERAGE = 0.85   # 题干字符在解析中能对齐的比例
MAX_DIFF_CHARS = 12   # 差异字数上限
MAX_DIFF_SPANS = 3    # 差异处数上限

_BLANK = re.compile(r"[（(]\s*[）)]")
_WS = re.compile(r"[\s　]+")
_PREFIX = re.compile(r"^(依据|根据|按照)[^，,：:。]{0,40}?(规定|要求)?[，,：:]")
_CLAUSE = re.compile(r"^(《[^》]{1,30}》)?(第[0-9一二三四五六七八九十百]+条|附录[A-Z]?[0-9.]*|[A-Z]?\.?[0-9]+(\.[0-9]+)+)?"
                     r"(（?[a-z0-9]）|[a-z]\)|\s)*(条)?(规定|原文为)?[：“]*")
_LEAD_NO = re.compile(r"^([（(][0-9一二三四五六七八九十a-z]+[）)]|[0-9a-z]+[.、)）]|.{0,12}?[0-9]+(\.[0-9]+)+.?)$")
_PUNCT = str.maketrans({"(": "（", ")": "）", ",": "，", ":": "：", ";": "；", "?": "？", "!": "！",
                        "\"": "“", "”": "“", "‘": "'", "’": "'", "∶": "：", "「": "“", "」": "“"})
_PUNCT_ONLY = re.compile(r"[，。、；：“'（）\-—…！？]")
_DIGIT = re.compile(r"[0-9.%％]")
_BOUND = set("。；！？：“\n")


def _norm(text: str) -> str:
    """去空白和（ ）占位、统一标点、剥掉「依据××安规，」与条款号前缀。"""
    s = _BLANK.sub("", _WS.sub("", text or "")).translate(_PUNCT)
    s = _CLAUSE.sub("", s, count=1)
    s = _PREFIX.sub("", s, count=1)
    s = _CLAUSE.sub("", s, count=1)
    return s.strip("。；，、 “")


def _merge(s: str, w: str, ops: list) -> list[list]:
    """数字整体扩展、相隔不超过 1 字的差异合并，并丢掉句首条款号插入。"""
    ops = [list(o) for o in ops]
    for o in ops:
        _, i1, i2, j1, j2 = o
        if _DIGIT.search(s[i1:i2] + w[j1:j2]) or (i1 > 0 and _DIGIT.match(s[i1 - 1])) or _DIGIT.match(s[i2:i2 + 1] or "x"):
            while i1 > 0 and j1 > 0 and _DIGIT.match(s[i1 - 1]) and s[i1 - 1] == w[j1 - 1]:
                i1, j1 = i1 - 1, j1 - 1
            while i2 < len(s) and j2 < len(w) and _DIGIT.match(s[i2]) and s[i2] == w[j2]:
                i2, j2 = i2 + 1, j2 + 1
        o[1:] = [i1, i2, j1, j2]
    out: list[list] = []
    for o in ops:
        if out and o[1] - out[-1][2] <= 1 and o[3] - out[-1][4] <= 1:
            out[-1] = ["replace", out[-1][1], o[2], out[-1][3], o[4]]
        else:
            out.append(o)
    if out and out[0][1] == out[0][2] and out[0][3] == 0 and _LEAD_NO.match(w[:out[0][4]]):
        out = out[1:]
    return [o for o in out if _PUNCT_ONLY.sub("", s[o[1]:o[2]] + w[o[3]:o[4]])]


def compute(stem: str | None, analysis: str | None) -> list[dict] | None:
    """不看题型和答案，只比对文本；不满足严格档阈值时返回 None。"""
    s, r = _norm(stem or ""), _norm(analysis or "")
    if not s or not r:
        return None
    blocks = [b for b in SequenceMatcher(None, s, r, autojunk=False).get_matching_blocks() if b.size >= 2]
    if not blocks or sum(b.size for b in blocks) / len(s) < MIN_COVERAGE:
        return None
    # 只在解析里与题干对齐的那句话中比较，窗口扩到句子边界，句首句尾的漏字也能捕获
    w0, w1 = blocks[0].b, blocks[-1].b + blocks[-1].size
    head_bound = _BOUND if blocks[0].a > 0 else _BOUND | {"，"}
    while w0 > 0 and r[w0 - 1] not in head_bound:
        w0 -= 1
    while w1 < len(r) and r[w1] not in _BOUND:
        w1 += 1
    w = r[w0:w1]
    ops = _merge(s, w, [o for o in SequenceMatcher(None, s, w, autojunk=False).get_opcodes() if o[0] != "equal"])
    diff_chars = sum(max(i2 - i1, j2 - j1) for _, i1, i2, j1, j2 in ops)
    if not ops or len(ops) > MAX_DIFF_SPANS or diff_chars > MAX_DIFF_CHARS:
        return None
    parts, k = [], 0
    for _, i1, i2, j1, j2 in ops:
        parts += [("eq", s[k:i1]), ("del", s[i1:i2]), ("ins", w[j1:j2])]
        k = i2
    parts.append(("eq", s[k:]))
    return [{"t": t, "s": text} for t, text in parts if text]


def trap_diff(qtype: str | None, answer: str | None, stem: str | None, analysis: str | None) -> list[dict] | None:
    """只对答案为「错误」的判断题计算对照片段。"""
    if qtype != QTYPE_JUDGE or answer not in ("B", "错误"):
        return None
    return compute(stem, analysis)


def seed_trap_tags(conn) -> int:
    """给还没有扣字眼标签的题库版本补写标签（启动、上传题库包时调用）。

    只写 tags/question_tags，幂等；ETL 重导会按 ETL_TAG_TYPES 重建，不依赖这里。
    """
    from app.models import TAG_TRAP
    banks = [r[0] for r in conn.execute(
        "SELECT id FROM bank_versions b WHERE NOT EXISTS (SELECT 1 FROM question_tags t "
        "WHERE t.bank_version_id = b.id AND t.tag_type = ?)", (TAG_TRAP,))]
    rows = [(bank, r[0], TAG_TRAP, TRAP_TAG) for bank in banks for r in conn.execute(
        "SELECT stable_id, qtype, answer, stem, analysis FROM question_versions "
        "WHERE bank_version_id = ? AND retired = 0 AND qtype = ?", (bank, QTYPE_JUDGE))
        if trap_diff(r[1], r[2], r[3], r[4])]
    if rows:
        conn.execute("INSERT OR IGNORE INTO tags (tag_type, tag_value) VALUES (?, ?)", (TAG_TRAP, TRAP_TAG))
        conn.executemany("INSERT OR IGNORE INTO question_tags (bank_version_id, stable_id, tag_type, tag_value) "
                         "VALUES (?, ?, ?, ?)", rows)
    return len(rows)
