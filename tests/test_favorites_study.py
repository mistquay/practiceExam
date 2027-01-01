"""收藏与看题模式接口。

运行：/d/services/mamba_envs/ame/python.exe -m pytest tests/test_favorites_study.py -q --basetemp <临时目录> -p no:cacheprovider
"""
from __future__ import annotations

import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[1]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from app.services import testkit as T  # noqa: E402

pytestmark = pytest.mark.skipif(not T.SOURCE_DB.is_file(), reason="缺少 data/exam.db")

SCOPE = {"scope_mode": "scope", "person_category": "重点人员", "specialty_code": "pd_live"}


@pytest.fixture
def env(tmp_path, monkeypatch):
    conn = T.connect(T.prepare(tmp_path, monkeypatch))
    admin = T.client()
    T.admin(admin)
    password = "fav-study-01"
    T.import_users(admin, [{"employee_no": no, "name": no, "team": "", "role": "examinee", "initial_password": password}
                           for no in ("F001", "F002")])
    users = []
    for no in ("F001", "F002"):
        c = T.client()
        T.login(c, no, password)
        users.append(c)
    yield conn, *users
    conn.close()


def test_favorite_add_list_remove_and_isolation(env):
    conn, u1, u2 = env
    sids = [r[0] for r in conn.execute("SELECT stable_id FROM question_versions WHERE retired = 0 ORDER BY id LIMIT 3")]
    for sid in sids:
        assert u1.put(f"/api/favorites/{sid}").status_code == 200
    assert u1.put(f"/api/favorites/{sids[0]}").status_code == 200  # 重复收藏不报错、不改变顺序

    items = u1.get("/api/favorites").json()["items"]
    assert [i["stable_id"] for i in items] == sids[::-1], "新收藏的在前"
    row = conn.execute("SELECT * FROM question_versions WHERE stable_id = ? AND retired = 0", (sids[0],)).fetchone()
    assert (items[-1]["stem"], items[-1]["answer"], items[-1]["basis"]) == (row["stem"], row["answer"], row["basis"])
    assert items[-1]["options"] and items[-1]["saved_at"]

    # 各页面星标用的接口只给编号
    assert set(u1.get("/api/favorites/ids").json()) == {"ids"}
    assert set(u1.get("/api/favorites/ids").json()["ids"]) == set(sids)

    # 别人看不到，也删不掉
    assert u2.get("/api/favorites").json()["items"] == [] and u2.get("/api/favorites/ids").json()["ids"] == []
    assert u2.delete(f"/api/favorites/{sids[0]}").status_code == 200
    assert len(u1.get("/api/favorites/ids").json()["ids"]) == 3

    # 练习、看题拿到的正是自己收藏的题
    practice = lambda c: {q["stable_id"] for q in c.get(  # noqa: E731
        "/api/practice/questions", params={"source": "favorite", "order": "random", "count": 200}).json()["questions"]}
    assert practice(u1) == set(sids) and practice(u2) == set()

    assert u1.delete(f"/api/favorites/{sids[1]}").status_code == 200
    assert practice(u1) == {sids[0], sids[2]}
    assert u1.delete(f"/api/favorites/{sids[1]}").status_code == 200  # 已移出再移出也算成功
    assert [i["stable_id"] for i in u1.get("/api/favorites").json()["items"]] == [sids[2], sids[0]]
    assert u1.put("/api/favorites/" + "0" * 40).status_code == 404
    assert T.client().get("/api/favorites").status_code == 401


def test_study_pages_cover_scope_without_records(env):
    """看题：整个范围按顺序分批取，带答案和解析；前后练习记录、错题本、学习概况都不变。"""
    conn, u1, _ = env

    def state():
        overview = u1.get("/api/me/overview").json()
        return ([conn.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0] for t in ("practice_records", "wrong_book")],
                [overview[k] for k in ("today", "accuracy", "wrong_book", "streak")])

    before = state()
    seen, total = [], None
    while total is None or len(seen) < total:
        page = u1.get("/api/practice/questions", params={**SCOPE, "count": 200, "offset": len(seen)}).json()
        assert page["questions"], "没到总数前每批都应有题"
        total = page["total"]
        seen += page["questions"]
    assert total == 920 and len({q["stable_id"] for q in seen}) == total, "不重不漏"
    assert all({"answer", "analysis", "basis", "analysis_diff"} <= q.keys() for q in seen)
    assert any(q["analysis"] for q in seen) and all(q["answer"] for q in seen)
    # 跳题取中间一批，与顺序取到的一致
    jump = u1.get("/api/practice/questions", params={**SCOPE, "count": 50, "offset": 500}).json()["questions"]
    assert [q["stable_id"] for q in jump] == [q["stable_id"] for q in seen[500:550]]
    assert state() == before


def test_note_library_lists_only_own_and_practices_exactly_those(env):
    conn, u1, u2 = env
    sids = [r[0] for r in conn.execute("SELECT stable_id FROM question_versions WHERE retired = 0 ORDER BY id LIMIT 300")][::100]
    for sid in sids:
        assert u1.put(f"/api/notes/{sid}", json={"content": f"第一行\n{sid}"}).status_code == 200
    assert u2.put(f"/api/notes/{sids[0]}", json={"content": "别人的"}).status_code == 200
    conn.execute("UPDATE question_notes SET updated_at = '2026-01-01T00:00:00+00:00'")
    conn.commit()
    assert u1.put(f"/api/notes/{sids[1]}", json={"content": "刚改过"}).status_code == 200

    library = lambda c: [i["stable_id"] for i in c.get("/api/notes/questions").json()["items"]]  # noqa: E731
    practice = lambda c: {q["stable_id"] for q in c.get(  # noqa: E731
        "/api/practice/questions", params={"source": "noted", "order": "random", "count": 200}).json()["questions"]}
    assert library(u1)[0] == sids[1] and set(library(u1)) == set(sids), "最近改过的在前，只有自己的"
    assert library(u2) == [sids[0]]
    item = u1.get("/api/notes/questions").json()["items"][0]
    assert item["stem"] and item["answer"] and item["saved_at"] > "2026-01-02"
    assert practice(u1) == set(sids) and practice(u2) == {sids[0]}

    assert u1.delete(f"/api/notes/{sids[1]}").status_code == 200
    assert set(library(u1)) == practice(u1) == {sids[0], sids[2]}
