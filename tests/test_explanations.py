"""题目原因说明：导入、版本对不上、不提前泄露答案、AI 资料。

运行：/d/services/mamba_envs/ame/python.exe -m pytest tests/test_explanations.py -q --basetemp <临时目录> -p no:cacheprovider
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[1]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from app.services import testkit as T  # noqa: E402

pytestmark = pytest.mark.skipif(not T.SOURCE_DB.is_file(), reason="缺少 data/exam.db")

REASON, TIP = "原因正文甲", "记忆点正文乙"


@pytest.fixture
def env(tmp_path, monkeypatch):
    db = T.prepare(tmp_path, monkeypatch)
    conn = T.connect(db)
    admin = T.client()
    T.admin(admin)
    password = "fav-study-01"
    T.import_users(admin, [{"employee_no": "E001", "name": "E001", "team": "", "role": "examinee", "initial_password": password}])
    user = T.client()
    T.login(user, "E001", password)
    yield db, conn, user, tmp_path
    conn.close()


def raw(q, **extra) -> dict:
    """生成结果的一行，带上不该外露的内部字段。"""
    wrong = ["B"] if q["qtype"] == "判断题" and q["answer"] == "B" else ["A"] if q["qtype"] == "判断题" else \
        [k for k in json.loads(q["options"]) if k not in q["answer"]]
    return {"stable_id": q["stable_id"], "version_hash": q["version_hash"], "qtype": q["qtype"],
            "reasons": [{"keys": wrong, "reason": REASON, "confidence": "medium"}], "tip": TIP,
            "unexplained": [{"keys": ["A"], "note": "内部说明"}], "suspect": "内部标记", "model": "m", "prompt_version": "p", **extra}


def load(db, tmp_path, rows) -> dict:
    from etl import explanations
    path = tmp_path / "why.jsonl"
    path.write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows), encoding="utf-8")
    return explanations.load(db, path)


def pick(conn, qtype, answer="%"):
    return conn.execute("SELECT * FROM question_versions WHERE retired = 0 AND qtype = ? AND answer LIKE ? "
                        "AND length(answer) < 4 ORDER BY id LIMIT 1", (qtype, answer)).fetchone()


def test_import_is_idempotent_and_keeps_only_display_fields(env):
    from etl import explanations
    db, conn, _, tmp_path = env
    q1, q2, q3 = pick(conn, "多选题"), pick(conn, "单选题"), pick(conn, "判断题")
    rows = [raw(q1), raw(q2, version_hash="0" * 40), raw(q3, reasons=[], tip="")]
    expect = {"imported": 2, "shown": 1, "version_mismatch": 1}  # 都空的不入库；版本对不上的入库但不显示
    assert load(db, tmp_path, rows) == expect
    dump = lambda: [tuple(r) for r in conn.execute("SELECT * FROM question_explanations ORDER BY 1, 2")]  # noqa: E731
    first = dump()
    assert load(db, tmp_path, rows) == expect and dump() == first
    assert not any(word in str(first) for word in ("medium", "内部", "confidence", "suspect"))

    # 打包后再导入，结果相同；同样输入打包逐字节一致
    packed = tmp_path / "why.jsonl.gz"
    explanations.pack(tmp_path / "why.jsonl", packed)
    once = packed.read_bytes()
    explanations.pack(tmp_path / "why.jsonl", packed)
    assert packed.read_bytes() == once
    assert explanations.load(db, packed) == expect and dump() == first
    # 换一份数据：旧的不残留
    assert load(db, tmp_path, [raw(q3)])["imported"] == 1 and len(dump()) == 1


def test_titles_and_version_mismatch(env):
    db, conn, user, tmp_path = env
    multi, single = pick(conn, "多选题"), pick(conn, "单选题")
    wrong, right = pick(conn, "判断题", "B"), pick(conn, "判断题", "A")
    load(db, tmp_path, [raw(multi), raw(wrong), raw(right), raw(single, version_hash="0" * 40)])
    for q in (multi, single, wrong, right):
        assert user.put(f"/api/favorites/{q['stable_id']}").status_code == 200
    got = {i["stable_id"]: i["why"] for i in user.get("/api/favorites").json()["items"]}
    assert got[single["stable_id"]] is None, "题目版本对不上的不显示"
    assert got[multi["stable_id"]]["title"] == "为什么不能选" and got[multi["stable_id"]]["tip"] == TIP
    assert got[multi["stable_id"]]["reasons"] == [
        {"keys": [k for k in json.loads(multi["options"]) if k not in multi["answer"]], "text": REASON}]
    assert got[wrong["stable_id"]]["title"] == "错在哪" and got[wrong["stable_id"]]["reasons"][0]["keys"] == []
    assert got[right["stable_id"]]["title"] == "要点"


def test_never_before_answer(env):
    """练习提交前、考试作答中都拿不到；提交 / 交卷后才有。"""
    db, conn, user, tmp_path = env
    sid = pick(conn, "多选题")["stable_id"]
    load(db, tmp_path, [raw(r) for r in conn.execute(
        "SELECT * FROM question_versions WHERE retired = 0 AND qtype IN ('单选题', '多选题', '判断题')")])
    leaked = lambda text: REASON in text or TIP in text or '"why"' in text  # noqa: E731
    search = lambda: user.get("/api/questions/search", params={"q": "接地线"}).text  # noqa: E731
    study = lambda: user.get("/api/practice/questions", params={"count": 5, "study": True}).text  # noqa: E731

    # 练习：取题、续练都不带，提交后才带
    assert not leaked(user.get("/api/practice/questions", params={"count": 50}).text)
    assert not leaked(user.get("/api/practice/questions", params={"count": 200, "stable_ids": [sid]}).text)
    answer = {"stable_id": sid, "user_answer": "A"}
    assert user.post("/api/practice/submit", json=answer).json()["why"]["tip"] == TIP
    # 看题、搜题、笔记题库本来就直接给答案
    user.put(f"/api/notes/{sid}", json={"content": "笔记"})
    assert REASON in study() and REASON in search() and REASON in user.get("/api/notes/questions").text

    # 考试作答中：考试接口没有，其他接口也停掉
    bank = conn.execute("SELECT id FROM bank_versions WHERE status = 'active'").fetchone()[0]
    start = user.post("/api/self-tests/start", json={"bank_id": bank, "counts": {"单选题": 2, "多选题": 2, "判断题": 1}, "duration_min": 30})
    assert start.status_code == 200, start.text
    exam = start.json()
    aid = exam["attempt_id"]
    taking = [start.text, user.get(f"/api/exams/{aid}").text, user.get(f"/api/self-tests/{aid}/review").text,
              study(), search(), user.get("/api/notes/questions").text, user.post("/api/practice/submit", json=answer).text]
    assert not any(REASON in text or TIP in text for text in taking)
    assert not leaked(taking[0] + taking[1] + taking[2])

    # 交卷后：说明跟着参考答案一起由自评接口给；/api/exams 的成绩本来就不带答案，也不带说明
    done = user.post(f"/api/exams/{aid}/submit", json={"responses": []})
    assert done.status_code == 200 and not leaked(done.text) and not leaked(user.get(f"/api/exams/{aid}").text)
    objective = user.get(f"/api/self-tests/{aid}/review").json()["objective"]
    assert len(objective) == 5 and all(o["answer"] and o["why"]["reasons"] for o in objective)
    assert REASON in search()


def test_ai_context_and_weak_points(env):
    from app.services import ai_context
    db, conn, user, tmp_path = env
    # 找一道有相近题的多选题，说明两边都要带上
    row = next(q for q in conn.execute("SELECT * FROM question_versions WHERE retired = 0 AND qtype = '多选题' ORDER BY id")
               if ai_context.similar(conn, q))
    near = ai_context.similar(conn, row)[0]
    other = conn.execute("SELECT * FROM question_versions WHERE retired = 0 AND stable_id LIKE ?", (near["编号"] + "%",)).fetchone()
    load(db, tmp_path, [raw(row), raw(other, tip="相近题的记忆点")])
    uid = conn.execute("SELECT id FROM users WHERE employee_no = 'E001'").fetchone()[0]
    _, data = ai_context.build_system(conn, uid, row, {}, True)
    assert "原因说明（为什么不能选）" in data and REASON in data and TIP in data and "相近题的记忆点" in data
    assert "内部" not in data and "medium" not in data

    # 薄弱点：只算本人；错题本排最前，正确率低的文件和题型给出去练入口
    bank = row["bank_version_id"]
    empty, go = ai_context.weak_points(conn, uid, bank)
    assert go == [] and "太少" in empty["建议先补（按顺序）"]
    subject = conn.execute("SELECT s.id, s.name, ss.source_file_id AS f FROM subjects s JOIN subject_sources ss ON ss.subject_id = s.id "
                           "WHERE s.bank_version_id = ? ORDER BY s.id LIMIT 1", (bank,)).fetchone()
    qs = conn.execute("SELECT qv.* FROM question_versions qv JOIN question_sources x ON x.stable_id = qv.stable_id AND x.bank_version_id = qv.bank_version_id "
                      "WHERE qv.retired = 0 AND qv.qtype = '单选题' AND x.source_file_id = ? LIMIT 12", (subject["f"],)).fetchall()
    for i, q in enumerate(qs):
        r = user.post("/api/practice/submit", json={"stable_id": q["stable_id"], "user_answer": q["answer"] if i < 3 else "H"})
        assert r.status_code == 200
    data, go = ai_context.weak_points(conn, uid, bank)
    assert go[0] == {"type": "wrong", "label": "错题本 · 9 题"}
    assert {"type": "qtype", "qtype": "单选题", "label": "单选题 · 正确率 25%"} in go
    files = [g for g in go if g["type"] == "file"]
    assert files and data["建议先补（按顺序）"] == [g["label"] for g in go] and len(data["错得最多的题"]) == 8
    for g in files:  # 入口就是现有练习的按文件取题
        assert user.get("/api/practice/questions", params={"subject_ids": [g["id"]]}).json()["total"] > 0
    admin_id = conn.execute("SELECT id FROM users WHERE employee_no = ?", (T.ADMIN_NO,)).fetchone()[0]
    assert ai_context.weak_points(conn, admin_id, bank)[1] == []
