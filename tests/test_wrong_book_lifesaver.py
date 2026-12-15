"""错题本连续答对移出 + 模拟考试保命题否决（仓库内 pytest 隔离副本）。"""
import json
from decimal import Decimal

from test_self_service import scenario  # noqa: F401
from app.services import exam


def begin(user, bank, counts, **kw):
    r = user.post('/api/self-tests/start', json={'bank_id': bank, 'counts': counts, **kw})
    assert r.status_code == 200, r.text
    return r.json()


def snapshots(conn, aid):
    return [json.loads(r[0]) for r in conn.execute(
        'SELECT snapshot_json FROM paper_questions WHERE paper_id=(SELECT paper_id FROM attempts WHERE id=?) ORDER BY seq', (aid,))]


def wrong_row(conn, sid):
    return conn.execute('SELECT wrong_count, correct_streak FROM wrong_book WHERE stable_id=?', (sid,)).fetchone()


def test_wrong_book_streak_removes_after_three_and_resets_on_wrong(scenario):
    _, _, user, conn, bank = scenario
    q = conn.execute("SELECT stable_id, answer FROM question_versions WHERE bank_version_id=? AND retired=0 "
                     "AND qtype='单选题' LIMIT 1", (bank,)).fetchone()
    sid, answer = q['stable_id'], q['answer']
    bad = 'D' if answer != 'D' else 'A'

    def submit(choice):
        r = user.post('/api/practice/submit', json={'bank_id': bank, 'stable_id': sid, 'user_answer': choice})
        assert r.status_code == 200, r.text

    submit(bad)
    assert tuple(wrong_row(conn, sid)) == (1, 0)
    submit(answer)
    submit(answer)
    assert tuple(wrong_row(conn, sid)) == (1, 2)
    submit('')  # 未作答按答错算，计数清零
    assert tuple(wrong_row(conn, sid)) == (2, 0)
    submit(answer)
    submit(answer)
    item = next(i for i in user.get('/api/records/wrong').json()['items'] if i['stable_id'] == sid)
    assert item['correct_streak'] == 2 and item['master_streak'] == 3
    submit(answer)
    assert wrong_row(conn, sid) is None  # 连续答对 3 次移出
    submit(answer)
    assert wrong_row(conn, sid) is None  # 不在错题本时答对不写入
    submit(bad)
    assert tuple(wrong_row(conn, sid)) == (1, 0)  # 移出后再错重新进入


def test_exam_right_answer_counts_and_short_blank_skips_wrong_book(scenario):
    _, _, user, conn, bank = scenario
    a = begin(user, bank, {'单选题': 2, '简答题': 1})
    qs = snapshots(conn, a['id'])
    objective = [q for q in qs if q['qtype'] != '简答题']
    short = next(q for q in qs if q['qtype'] == '简答题')
    for q in objective:  # 先在错题本里放一条
        conn.execute("INSERT INTO wrong_book (user_id, stable_id, bank_version_id, last_wrong_at) "
                     "SELECT id, ?, ?, '2026-01-01' FROM users WHERE employee_no='free_user'", (q['stable_id'], bank))
    conn.commit()
    r = user.post(f"/api/exams/{a['id']}/submit", json={'responses': [
        {'stable_id': q['stable_id'], 'choice': q['answer']} for q in objective]})
    assert r.status_code == 200, r.text
    assert all(wrong_row(conn, q['stable_id'])['correct_streak'] == 1 for q in objective)
    assert wrong_row(conn, short['stable_id']) is None


def test_lifesaver_zero_score_only_when_enabled(scenario):
    _, _, user, conn, bank = scenario
    counts = {'单选题': 5}
    on = begin(user, bank, counts, tags=['protected'], lifesaver_rule=True)
    off = begin(user, bank, counts, tags=['protected'])
    assert on['lifesaver_rule'] is True and off['lifesaver_rule'] is False
    assert all(q['is_protected'] == 1 for q in on['questions'])

    results = {}
    for name, a in (('on', on), ('off', off)):
        qs = snapshots(conn, a['id'])
        assert all(q['is_protected'] == 1 for q in qs)
        responses = [{'stable_id': q['stable_id'], 'choice': q['answer']} for q in qs[1:]]  # 第 1 题不作答
        r = user.post(f"/api/exams/{a['id']}/submit", json={'responses': responses})
        assert r.status_code == 200, r.text
        results[name] = r.json()

    res = results['on']
    assert res['score'] == 0 and res['passed'] is False
    assert res['result']['raw_score'] == 80
    assert [w['seq'] for w in res['result']['lifesaver_wrong']] == [1]
    assert results['off']['score'] == 80 and results['off']['result']['lifesaver_wrong'] == []
    # 逐题得分照常保留
    earned = conn.execute('SELECT SUM(score) FROM attempt_answers WHERE attempt_id=?', (on['id'],)).fetchone()[0]
    assert Decimal(str(earned)) == 80
    # 重算（简答自评 / 人工阅卷后）仍保持 0 分、不通过
    assert exam.recompute_score(conn, on['id']) == 0
    conn.commit()
    row = conn.execute('SELECT score, passed FROM attempts WHERE id=?', (on['id'],)).fetchone()
    assert (row['score'], row['passed']) == (0, 0)
    history = {e['id']: e for e in user.get('/api/exams').json()['exams']}
    assert history[on['id']]['lifesaver_failed'] is True and history[off['id']]['lifesaver_failed'] is False
