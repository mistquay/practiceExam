"""扣字眼判断题对照：纯函数口径 + 启动补写标签与练习接口回归（仅隔离副本）。"""
from __future__ import annotations

import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app.services import testkit as T
from app.services.trap_diff import trap_diff

STEM = "依据配电安规，若配合停电线路属于其他单位，应由检修（施工）单位事先书面申请，经配合停电线路的运维管理单位同意，并停电。（ ）"
ANALYSIS = "依据配电安规，若配合停电线路属于其他单位，应由检修（施工）单位事先书面申请，经配合停电线路的运维管理单位同意，并停电、验电、接地。"


def test_trap_diff_marks_changed_words_and_skips_non_original():
    # 句尾漏字：题干前缀和（ ）占位被去掉，只标出原文多出的「、验电、接地」
    assert trap_diff("判断题", "B", STEM, ANALYSIS) == [
        {"t": "eq", "s": "若配合停电线路属于其他单位，应由检修（施工）单位事先书面申请，经配合停电线路的运维管理单位同意，并停电"},
        {"t": "ins", "s": "、验电、接地"},
    ]
    # 数字整体替换，解析开头的条款号不算差异
    assert trap_diff("判断题", "B", "依据营销安规，已终结的工作票、现场勘察记录至少应保存2年。（  ）",
                     "《营销安规》6.3.10.11原文为“已终结的工作票、现场勘察记录至少应保存1年。”") == [
        {"t": "eq", "s": "已终结的工作票、现场勘察记录至少应保存"}, {"t": "del", "s": "2"}, {"t": "ins", "s": "1"},
        {"t": "eq", "s": "年"},
    ]
    # 解释性解析、答案为正确、非判断题、解析与题干一致：都不标
    assert trap_diff("判断题", "B", "根据水电厂动力安规规定，紧急情况下，在做好安全措施后允许使用有缺陷的焊接工具和设备。（  ）",
                     "根据水电厂动力安规规定：任何情况下不准使用有缺陷的焊接工具和设备。") is None
    assert trap_diff("判断题", "A", STEM, ANALYSIS) is None
    assert trap_diff("单选题", "B", STEM, ANALYSIS) is None
    assert trap_diff("判断题", "B", STEM, STEM) is None


@pytest.mark.skipif(not T.SOURCE_DB.is_file(), reason="缺少题库")
def test_bootstrap_seeds_trap_tag_and_practice_returns_diff(tmp_path, monkeypatch):
    db = T.prepare(tmp_path, monkeypatch)
    conn = T.connect(db)
    bank = T.active_bank_id(conn)
    tagged = conn.execute("SELECT COUNT(*) FROM question_tags WHERE bank_version_id = ? AND tag_type = 'trap' "
                          "AND tag_value = '扣字眼'", (bank,)).fetchone()[0]
    conn.close()
    assert tagged > 500
    c = T.client()
    T.admin(c)
    facets = c.get("/api/practice/filters", params={"bank_id": bank}).json()
    assert "trap:扣字眼" in {t["code"] for t in facets["tags"]}
    data = c.get("/api/practice/questions", params={"bank_id": bank, "tags": "trap:扣字眼", "count": 50}).json()
    assert data["total"] == tagged
    assert all(q["qtype"] == "判断题" and q["answer"] == "B" and q["analysis_diff"] for q in data["questions"])
    q = data["questions"][0]
    r = c.post("/api/practice/submit", json={"bank_id": bank, "stable_id": q["stable_id"], "user_answer": "A"})
    assert r.status_code == 200 and r.json()["analysis_diff"] == q["analysis_diff"]
