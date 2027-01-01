"""考试范围：范围函数、我的方向、模拟考试必答题、模板组卷题池，以及 0006 方向回填。

运行：/d/services/mamba_envs/ame/python.exe -m pytest tests/test_scope.py -q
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

PERSON_FILES = {
    "重点人员": {"1", "4", "7", "15", "18", "19", "21", "22", "23", "24", "30-1", "37", "43", "44", "45", "46", "Z"},
    "一线人员": {"1", "5", "8", "15", "18", "19", "21", "22", "23", "24", "30-1", "37", "43", "45", "46", "Z"},
}


@pytest.fixture
def env(tmp_path, monkeypatch):
    db = T.prepare(tmp_path, monkeypatch)
    conn = T.connect(db)
    yield db, conn, T.active_bank_id(conn)
    conn.close()


@pytest.fixture
def user(env):
    admin = T.client()
    T.admin(admin)
    T.import_users(admin, [{"employee_no": "S001", "name": "王五", "team": "配电一班", "role": "examinee",
                            "initial_password": "Pass@001"}])
    c = T.client()
    T.login(c, "S001", "Pass@001")
    return c


def _scope_ids(conn, files):
    return {r[0] for r in conn.execute(
        "SELECT DISTINCT stable_id FROM question_sources WHERE source_file_id IN (SELECT value FROM json_each(?))",
        (json.dumps(files),))}


@pytest.mark.parametrize("person, files, total", [("重点人员", 18, 920), ("一线人员", 17, 899)])
def test_scope_function_counts_by_file(env, person, files, total):
    from app.services import subjects as S
    _, conn, bank = env
    summary = S.scope_summary(conn, bank, person, "pd_live")
    assert summary["file_count"] == files and summary["question_count"] == total
    codes = {S.split_name(r[0])[0] for r in conn.execute(
        "SELECT name FROM subjects WHERE id IN (SELECT value FROM json_each(?))",
        (json.dumps(S.subject_ids_of(conn, S.exam_scope(conn, bank, person, "pd_live"))),))}
    assert codes == PERSON_FILES[person] | {"30-4"}


def test_profile_and_catalog_by_file(env, user):
    _, conn, bank = env
    options = {o["person_category"]: o["electives"] for o in user.get("/api/me/profile").json()["options"]}
    assert [e["code"] for e in options["重点人员"] if e["domain"] == "配电安规"] == [
        "pd_primary", "pd_secondary", "pd_live", "pd_dispatch", "pd_cable", "pd_construction"]
    assert options["领导人员"] == []
    for body in ({"person_category": "重点人员"}, {"person_category": "重点人员", "specialty_code": "pd_general"},
                 {"person_category": "领导人员", "specialty_code": "pd_live"}, {"person_category": "x"}):
        assert user.put("/api/me/profile", json=body).status_code == 400
    assert user.get("/api/me/scope", params={"person_category": "一线人员", "specialty_code": "pd_live"}).json()[
        "question_count"] == 899
    r = user.put("/api/me/profile", json={"person_category": "重点人员", "specialty_code": "pd_live"})
    assert r.status_code == 200 and r.json()["profile"]["specialty_code"] == "pd_live"
    cat = user.get("/api/catalog").json()
    assert cat["scope"]["file_count"] == 18 and cat["scope"]["question_count"] == 920
    mine = [s for s in cat["subjects"] if s["in_scope"]]
    assert len(mine) == 18 and len(cat["subjects"]) == 99
    assert {s["code"]: s["kind"] for s in mine}["30-4"] == "elective"
    assert {s["code"]: s["kind"] for s in mine}["30-1"] == "core"
    assert {s["code"]: s["total"] for s in mine}["4"] == 31  # 同名不同号不再合并
    practice = user.get("/api/practice/filters", params={
        "scope_mode": "scope", "person_category": "重点人员", "specialty_code": "pd_live"}).json()
    assert practice["total"] == 920


def test_outsourcing_scope_uses_union_of_selected_subjects(env, user):
    from app.services import subjects as S
    _, conn, bank = env
    ids = [r[0] for r in conn.execute(
        "SELECT stable_id FROM question_versions WHERE bank_version_id = ? AND retired = 0 ORDER BY id LIMIT 6",
        (bank,))]
    pools = {
        "工作负责人-配电电缆（含站室）": ids[:2], "工作负责人-配电架空": ids[1:3],
        "工作负责人-配电通用": ids[2:4], "隐患题库": ids[3:5], "工作负责人-输电通用": ids[5:],
    }
    with conn:
        for name, questions in pools.items():
            file_id = conn.execute(
                "INSERT INTO source_files (bank_version_id, rel_path, md5, real_format) VALUES (?, ?, 'test', 'ooxml')",
                (bank, f"外包安规/{name}.xlsx")).lastrowid
            conn.executemany("INSERT INTO question_sources VALUES (?, ?, ?)",
                             [(bank, sid, file_id) for sid in questions])
        S.sync_subjects(conn, bank)

    selected = [name for name in pools if "输电" not in name]
    user.post("/api/practice/submit", json={"bank_id": bank, "stable_id": ids[1], "user_answer": "A"}).raise_for_status()
    user.put("/api/me/profile", json={"outsourcing_role": "工作负责人", "subject_names": selected}).raise_for_status()
    profile = user.get("/api/me/profile").json()["profile"]["outsourcing"]
    catalog = user.get("/api/catalog").json()
    assert profile["active"] and {s["name"] for s in catalog["subjects"] if s["in_scope"]} == set(selected)
    assert catalog["scope"]["question_count"] == 5 and catalog["scope"]["practiced"] == 1
    questions = user.get("/api/practice/questions", params={"subject_ids": profile["subject_ids"]}).json()["questions"]
    assert {q["stable_id"] for q in questions} == set(ids[:5])


def test_mock_exam_always_has_19_required(env, user):
    from app.rules.templates import required_19
    _, conn, bank = env
    required = set(required_19())
    for _ in range(3):
        r = user.post("/api/self-tests/start", json={
            "bank_id": bank, "scope_mode": "scope", "person_category": "一线人员", "specialty_code": "pd_live",
            "counts": {"单选题": 40, "多选题": 30, "判断题": 30}})
        assert r.status_code == 200, r.text
        paper = conn.execute("SELECT paper_id FROM attempts WHERE id=?", (r.json()["id"],)).fetchone()[0]
        rows = conn.execute("SELECT stable_id, is_required FROM paper_questions WHERE paper_id=?", (paper,)).fetchall()
        assert len(rows) == 100 and required <= {s for s, _ in rows}
        assert {s for s, flag in rows if flag} == required


@pytest.mark.parametrize("person", ["重点人员", "一线人员"])
def test_template_pool_equals_scope(env, person):
    from app.rules.paper import load_pool, template_for
    from app.services import subjects as S
    _, conn, bank = env
    tid = conn.execute("SELECT id FROM paper_templates WHERE person_category=? AND code NOT LIKE '__system%'",
                       (person,)).fetchone()[0]
    template = template_for(conn, tid)
    pool = {q["stable_id"] for q in load_pool(conn, template, person, "pd_live")}
    objective = {r[0] for r in conn.execute(
        "SELECT stable_id FROM question_versions WHERE bank_version_id=? AND retired=0 AND auto_gradable=1", (bank,))}
    expected = (_scope_ids(conn, S.exam_scope(conn, bank, person, "pd_live")) & objective) \
        - set(template["exclude_question_ids"])
    assert pool == expected and len(pool) == {"重点人员": 888, "一线人员": 867}[person]


def test_migration_0006_backfills_specialty_code(tmp_path, monkeypatch):
    from app.db import connect
    from app.db.migrate import upgrade
    from app.services.question_sources import seed_legacy_sources
    from app.services.subjects import sync_subjects

    db = T.clone_db(tmp_path / "exam.db")
    monkeypatch.setenv("EXAM_DB_PATH", str(db))
    upgrade(db, to="0005")
    conn = connect(db)
    with conn:
        seed_legacy_sources(conn)
        bank = conn.execute("SELECT id FROM bank_versions WHERE status='active'").fetchone()[0]
        sync_subjects(conn, bank)
        live = conn.execute("SELECT id FROM subjects WHERE name='30-4-配电安规-配电带电专业'").fetchone()[0]
        conn.execute("INSERT INTO users (employee_no, name, password_hash, role, active, must_change_password, "
                     "created_at) VALUES ('u1', 'u1', 'x', 'examinee', 1, 0, '2026-01-01'), "
                     "('u2', 'u2', 'x', 'examinee', 1, 0, '2026-01-01')")
        conn.execute("INSERT INTO user_study_profiles VALUES (1, ?, '重点人员', ?, '2026-01-01'), "
                     "(2, ?, '领导人员', NULL, '2026-01-01')", (bank, live, bank))
    conn.close()
    assert upgrade(db) == ["0006", "0007", "0008", "0009", "0010", "0011", "0012", "0013", "0014", "0015", "0016", "0017", "0018"]
    conn = connect(db)
    rows = conn.execute("SELECT user_id, elective_subject_id, specialty_code FROM user_study_profiles "
                        "ORDER BY user_id").fetchall()
    conn.close()
    assert [tuple(r) for r in rows] == [(1, live, "pd_live"), (2, None, None)]


def test_mobile_legend_counts_each_question_once(env, user):
    """手机学习台图例：跨文件重复的题只算一次，四项相加等于总题数；多文件时按 薄弱 → 练习中 → 已掌握 取第一个。"""
    from app.services import subjects as S
    _, conn, bank = env
    rows = conn.execute(
        "SELECT stable_id, answer FROM question_versions WHERE bank_version_id = ? AND retired = 0 "
        "AND qtype = '单选题' AND answer IN ('A', 'B', 'C', 'D') ORDER BY id LIMIT 5", (bank,)).fetchall()
    ids, answers = [r[0] for r in rows], {r[0]: r[1] for r in rows}
    pools = {"工作负责人-配电电缆（含站室）": ids[:2], "工作负责人-配电架空": ids[1:3],
             "工作负责人-配电通用": ids[2:4], "隐患题库": ids[3:5]}
    with conn:
        for name, questions in pools.items():
            file_id = conn.execute(
                "INSERT INTO source_files (bank_version_id, rel_path, md5, real_format) VALUES (?, ?, 'test', 'ooxml')",
                (bank, f"外包安规/{name}.xlsx")).lastrowid
            conn.executemany("INSERT INTO question_sources VALUES (?, ?, ?)", [(bank, sid, file_id) for sid in questions])
        S.sync_subjects(conn, bank)
    user.put("/api/me/profile", json={"outsourcing_role": "工作负责人", "subject_names": list(pools)}).raise_for_status()
    wrong = "B" if answers[ids[1]] == "A" else "A"
    for sid, given in ((ids[1], wrong), (ids[3], answers[ids[3]]), (ids[4], answers[ids[4]])):
        user.post("/api/practice/submit", json={"bank_id": bank, "stable_id": sid, "user_answer": given}).raise_for_status()
    scope = user.get("/api/catalog").json()["scope"]
    # 电缆、架空各练 1 题全错 → 薄弱；通用 1/2 全对 → 练习中；隐患 2/2 全对 → 已掌握
    # ids[1] 在电缆和架空 → 薄弱；ids[3] 在通用和隐患 → 练习中（先于已掌握）；ids[4] 只在隐患 → 已掌握
    assert scope["legend"] == {"weak": 1, "doing": 1, "done": 1, "todo": 2}
    assert sum(scope["legend"].values()) == scope["question_count"] == 5
    assert scope["legend"]["todo"] == scope["question_count"] - scope["practiced"]
