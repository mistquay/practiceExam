"""AI 答疑：配置、密钥、出网拦截、考试锁、次数、对话隔离、流式、退档、工具、Claude 原生协议。

上游一律用 httpx.MockTransport 假服务，不调任何收费接口。
运行：/d/services/mamba_envs/ame/python.exe -m pytest tests/test_ai.py -q
"""
from __future__ import annotations

import asyncio
import json
import sqlite3
import sys
from pathlib import Path

import httpx
import pytest

REPO_ROOT = Path(__file__).resolve().parents[1]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from app.services import testkit as T  # noqa: E402

pytestmark = pytest.mark.skipif(not T.SOURCE_DB.is_file(), reason="缺少 data/exam.db")

FAKE_KEY = "test-key-not-real-1234"


# ───────────────────────── 假上游 ─────────────────────────

def sse(*chunks) -> bytes:
    return b"".join(f"data: {json.dumps(c, ensure_ascii=False)}\n\n".encode() for c in chunks) + b"data: [DONE]\n\n"


class Upstream:
    """模拟 OpenAI 兼容服务；mode 控制行为，requests 记录收到的请求体。"""

    def __init__(self):
        self.requests: list[dict] = []
        self.reject_effort = False
        self.tool_first = False
        self.tool_name = "my_progress"
        self.status = 200
        self.strict_reasoning = False  # 学 DeepSeek：带工具时任何一条 assistant 消息缺 reasoning_content 就 400
        self.rejected = 0

    def handler(self, request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/models"):
            if request.headers.get("authorization") != f"Bearer {FAKE_KEY}":
                return httpx.Response(401, json={"error": {"message": f"bad key {FAKE_KEY}"}})
            return httpx.Response(200, json={"data": [{"id": "fake-model"}, {"id": "other"}]})
        body = json.loads(request.content)
        self.requests.append(body)
        if self.status != 200:
            return httpx.Response(self.status, json={"error": {"message": "upstream secret detail"}})
        if self.reject_effort and "reasoning_effort" in body:
            return httpx.Response(400, json={"error": {"message": "reasoning_effort not supported"}})
        if self.strict_reasoning and body.get("tools") and any(
                m["role"] == "assistant" and not m.get("reasoning_content") for m in body["messages"]):
            self.rejected += 1
            return httpx.Response(400, json={"error": {"message": "Missing reasoning_content in assistant message"}})
        if body.get("tools") and (self.tool_first or "ping" in json.dumps(body["messages"], ensure_ascii=False)) \
                and not any(m.get("role") == "tool" for m in body["messages"]):
            name = "ping" if body["tools"][0]["function"]["name"] == "ping" else self.tool_name
            content = sse({"choices": [{"delta": {"reasoning_content": "先查数据"}}]},
                          {"choices": [{"delta": {"tool_calls": [{"index": 0, "id": "c1", "function": {"name": name, "arguments": ""},
                                                                  "extra_content": {"google": {"thought_signature": "sig1"}}}]}}]},
                          {"choices": [{"delta": {"tool_calls": [{"index": 0, "function": {"arguments": "{}"}}]}, "finish_reason": "tool_calls"}]})
        else:
            content = sse({"choices": [{"delta": {"reasoning_content": "想一想"}}]},
                          {"choices": [{"delta": {"content": "<think>内部</think>**答案**：A"}}]},
                          {"choices": [{"delta": {"content": "，依据配电安规 99.88.77。"}, "finish_reason": "stop"}]},
                          {"choices": [], "usage": {"prompt_tokens": 120, "completion_tokens": 30}})
        return httpx.Response(200, content=content, headers={"content-type": "text/event-stream"})


@pytest.fixture
def env(tmp_path, monkeypatch):
    monkeypatch.setenv("EXAM_AI_SECRET_KEY", "unit-test-master")
    db = T.prepare(tmp_path, monkeypatch)
    from app.services import ai_chat, ai_client
    up = Upstream()
    monkeypatch.setattr(ai_client, "_transport", httpx.MockTransport(up.handler))

    async def resolve(host, port):
        return {"api.public.test": ["93.184.216.34"], "inner.test": ["10.1.2.3"]}.get(host, ["93.184.216.34"])
    monkeypatch.setattr(ai_client, "_resolve", resolve)
    ai_chat._recent.clear()
    ai_chat._busy.clear()
    return {"db": db, "up": up}


@pytest.fixture
def clients(env):
    admin = T.client()
    T.admin(admin)
    T.import_users(admin, [
        {"employee_no": "U1", "name": "甲", "team": "", "role": "examinee", "initial_password": "Passw0rd!1"},
        {"employee_no": "U2", "name": "乙", "team": "", "role": "examinee", "initial_password": "Passw0rd!2"},
    ])
    u1, u2 = T.client(), T.client()
    T.login(u1, "U1", "Passw0rd!1")
    T.login(u2, "U2", "Passw0rd!2")
    return admin, u1, u2


SITE = {"provider": "custom", "base_url": "http://fake.local/v1", "model": "fake-model", "thinking": "medium", "api_key": FAKE_KEY}


def open_site(admin, **settings):
    assert admin.put("/api/admin/ai/source", json=SITE).status_code == 200
    body = {"open_to_users": True, "allow_own": False, "per_user_daily": 30, "site_daily": 600, **settings}
    assert admin.put("/api/admin/ai/settings", json=body).status_code == 200


def events(text: str) -> list[tuple[str, dict]]:
    out = []
    for block in text.split("\n\n"):
        lines = dict(line.split(": ", 1) for line in block.splitlines() if ": " in line and not line.startswith(":"))
        if "event" in lines:
            out.append((lines["event"], json.loads(lines["data"])))
    return out


def a_question(db: Path) -> str:
    conn = sqlite3.connect(db)
    sid = conn.execute("SELECT stable_id FROM question_versions WHERE retired = 0 AND basis IS NOT NULL ORDER BY id LIMIT 1").fetchone()[0]
    conn.close()
    return sid


# ───────────────────────── 映射表 ─────────────────────────

def test_thinking_candidates():
    from app.services.ai_providers import candidates
    assert candidates("deepseek", "high")[0] == ("high", {"thinking": {"type": "enabled"}, "reasoning_effort": "max"})
    assert candidates("deepseek", "medium")[0][1]["reasoning_effort"] == "high"
    assert candidates("anthropic", "low")[0][1] == {"thinking": {"type": "adaptive", "display": "summarized"}, "output_config": {"effort": "low"}}
    assert candidates("qwen", "off")[0][1] == {"enable_thinking": False}
    assert candidates("kimi", "off")[0][0] == "low"  # 关不掉
    assert candidates("kimi", "high")[0][1] == {"reasoning_effort": "high"}  # 不用最贵的 max
    assert candidates("openrouter", "medium")[0][1] == {"reasoning": {"effort": "medium"}}
    for provider in ("openai", "anthropic", "gemini", "deepseek", "qwen", "kimi", "zhipu", "doubao", "openrouter", "custom"):
        for level in ("off", "low", "medium", "high"):
            assert candidates(provider, level)[-1] == ("auto", {})
    assert candidates("zhipu", "auto") == [("auto", {})]


# ───────────────────────── 配置与密钥 ─────────────────────────

def test_admin_config_key_masked_and_bound(env, clients):
    admin, u1, _ = clients
    assert u1.get("/api/ai/status").json()["visible"] is False  # 默认不开放、没配置：普通用户看不到入口
    r = admin.put("/api/admin/ai/source", json=SITE)
    assert r.status_code == 200 and r.json()["has_key"] and r.json()["key_hint"] == "1234"
    view = admin.get("/api/admin/ai").text
    assert FAKE_KEY not in view
    conn = sqlite3.connect(env["db"])
    cipher = conn.execute("SELECT key_cipher FROM ai_sources WHERE owner_user_id IS NULL").fetchone()[0]
    assert FAKE_KEY not in cipher
    audits = " ".join(r[0] or "" for r in conn.execute("SELECT after_value FROM audit_logs WHERE action LIKE 'ai.%'"))
    conn.close()
    assert FAKE_KEY not in audits
    # 留空密钥同地址沿用；换地址不填密钥要求重填
    assert admin.put("/api/admin/ai/source", json={**SITE, "api_key": "", "model": "other"}).json()["has_key"]
    r = admin.put("/api/admin/ai/source", json={**SITE, "api_key": "", "base_url": "http://elsewhere.local/v1"})
    assert r.status_code == 400 and "重新填写密钥" in r.json()["detail"]
    assert u1.get("/api/admin/ai").status_code == 403


def test_no_master_key(env, clients, monkeypatch):
    admin, _, _ = clients
    monkeypatch.delenv("EXAM_AI_SECRET_KEY")
    assert admin.get("/api/admin/ai").json()["key_ready"] is False
    r = admin.put("/api/admin/ai/source", json=SITE)
    assert r.status_code == 400 and "主密钥" in r.json()["detail"]


def test_models_and_test_connection(env, clients):
    admin, _, _ = clients
    assert admin.post("/api/admin/ai/models", json=SITE).json()["models"] == ["fake-model", "other"]
    r = admin.post("/api/admin/ai/models", json={**SITE, "api_key": "wrong"})
    assert r.status_code == 502 and "密钥" in r.json()["detail"] and FAKE_KEY not in r.text
    admin.put("/api/admin/ai/source", json=SITE)
    r = admin.post("/api/admin/ai/test", json={**SITE, "api_key": ""}).json()
    assert r["ok"] and [s["ok"] for s in r["steps"]] == [True, True, True]
    src = admin.get("/api/admin/ai").json()["source"]
    assert src["tools"] is True and src["thinking_used"] == "medium"


# ───────────────────────── 出网拦截 ─────────────────────────

def test_own_source_blocks_private(env, clients):
    admin, u1, _ = clients
    admin.put("/api/admin/ai/settings", json={"open_to_users": False, "allow_own": True, "per_user_daily": 30, "site_daily": 600})
    own = {"provider": "custom", "model": "fake-model", "thinking": "auto", "api_key": FAKE_KEY}
    for url in ("http://api.public.test/v1", "https://10.0.0.1/v1", "https://inner.test/v1", "https://localhost/v1",
                "https://169.254.0.23/v1", "https://intranet/v1"):
        r = u1.put("/api/ai/my-source", json={**own, "base_url": url})
        assert r.status_code == 400, (url, r.text)
    r = u1.put("/api/ai/my-source", json={**own, "base_url": "https://api.public.test/v1"})
    assert r.status_code == 200
    status = u1.get("/api/ai/status").json()
    assert status["visible"] and status["ready"] and status["source"].startswith("我的")


def test_pinned_ip_prefers_ipv4(monkeypatch):
    """自填地址钉 IP 时优先 IPv4（服务器容器没有 IPv6，钉到 IPv6 会连不上）；Host 与 SNI 仍是原域名。"""
    from app.services import ai_client

    async def resolve(host, port):
        return ["2408:400a::1", "39.96.198.249"]
    monkeypatch.setattr(ai_client, "_resolve", resolve)
    url, headers, ext = asyncio.run(ai_client._target("https://api.public.test/v1/models", False))
    assert url == "https://39.96.198.249/v1/models" and headers == {"Host": "api.public.test"} and ext == {"sni_hostname": "api.public.test"}


def test_no_redirect_follow(env, clients, monkeypatch):
    from app.services import ai_client
    monkeypatch.setattr(ai_client, "_transport", httpx.MockTransport(
        lambda req: httpx.Response(302, headers={"location": "http://10.0.0.1/"})))
    admin, _, _ = clients
    assert admin.post("/api/admin/ai/models", json=SITE).status_code == 502


# ───────────────────────── 对话 ─────────────────────────

def test_chat_stream_store_and_isolation(env, clients):
    admin, u1, u2 = clients
    open_site(admin)
    sid = a_question(env["db"])
    r = u1.post("/api/ai/chat", json={"message": "讲解这题", "stable_id": sid, "context": {"kind": "practice", "choice": "B"}})
    assert r.status_code == 200 and r.headers["content-type"].startswith("text/event-stream")
    assert "content-encoding" not in r.headers
    evs = events(r.text)
    kinds = [k for k, _ in evs]
    assert kinds[0] == "start" and "reasoning" in kinds and kinds[-1] == "done"
    text = "".join(d["text"] for k, d in evs if k == "delta")
    assert text == "**答案**：A，依据配电安规 99.88.77。"  # <think> 不进正文
    done = evs[-1][1]
    assert done["status"] == "done" and done["grounding"]["status"] == "unverified" and "99.88.77" in done["grounding"]["unknown"]
    assert done["remaining"] == 29
    # 提示词：拒答话术、资料包裹、只含本人数据
    system = env["up"].requests[-1]["messages"][0]["content"]
    assert "这个问题和练题、安规学习无关" in system and "<<<DATA" in system and "本次作答" in system
    assert "乙" not in system and "U2" not in system
    # 存库：正文、来源、模型；不存思考
    conv = u1.get(f"/api/ai/questions/{sid}").json()
    assert [m["role"] for m in conv["messages"]] == ["user", "assistant"]
    assert conv["messages"][1]["content"] == text and conv["messages"][1]["model"] == "fake-model"
    conn = sqlite3.connect(env["db"])
    assert "想一想" not in json.dumps(conn.execute("SELECT * FROM ai_messages").fetchall(), ensure_ascii=False)
    conn.close()
    # 第二轮带历史正文
    u1.post("/api/ai/chat", json={"message": "为什么不选 B", "conversation_id": conv["id"]})
    sent = env["up"].requests[-1]["messages"]
    assert [m["role"] for m in sent[1:]] == ["user", "assistant", "user"]
    # 别人看不到、删不了
    assert u2.get(f"/api/ai/conversations/{conv['id']}").status_code == 404
    assert u2.delete(f"/api/ai/conversations/{conv['id']}").status_code == 404
    assert u2.get("/api/ai/conversations").json()["conversations"] == []
    assert len(u1.get("/api/ai/conversations").json()["conversations"]) == 1
    # 管理员用量里有次数，没有内容
    usage = admin.get("/api/admin/ai/usage").json()["rows"]
    assert usage[0]["requests"] == 2 and "讲解" not in json.dumps(usage, ensure_ascii=False)
    assert u1.delete("/api/ai/conversations").json()["deleted"] == 1


def test_exam_lock(env, clients):
    admin, u1, _ = clients
    open_site(admin)
    conn = sqlite3.connect(env["db"])
    conn.execute("PRAGMA foreign_keys = OFF")
    uid = conn.execute("SELECT id FROM users WHERE employee_no = 'U1'").fetchone()[0]
    conn.execute("INSERT INTO attempts (user_id, paper_id, started_at, deadline_at, status) "
                 "VALUES (?, 999999, '2026-01-01T00:00:00+00:00', '2999-01-01T00:00:00+00:00', 'in_progress')", (uid,))
    conn.commit()
    sid = a_question(env["db"])
    assert u1.get("/api/ai/status").json()["locked"] is True
    for method, path, body in (("post", "/api/ai/chat", {"message": "讲解", "stable_id": sid}),
                               ("get", "/api/ai/conversations", None), ("get", f"/api/ai/questions/{sid}", None)):
        r = getattr(u1, method)(path, **({"json": body} if body else {}))
        assert r.status_code == 423, (path, r.status_code)
    # 过期未交的卷（懒交卷）不锁
    conn.execute("UPDATE attempts SET deadline_at = '2020-01-01T00:00:00+00:00' WHERE user_id = ?", (uid,))
    conn.commit()
    conn.close()
    assert u1.get("/api/ai/status").json()["locked"] is False
    assert u1.post("/api/ai/chat", json={"message": "讲解", "stable_id": sid}).status_code == 200


def test_daily_quota(env, clients):
    admin, u1, _ = clients
    open_site(admin, per_user_daily=1)
    assert u1.post("/api/ai/chat", json={"message": "你好"}).status_code == 200
    r = u1.post("/api/ai/chat", json={"message": "再问"})
    assert r.status_code == 429 and "用完" in r.json()["detail"]


def test_failure_refunds_and_hides_upstream(env, clients):
    admin, u1, _ = clients
    open_site(admin, per_user_daily=1)
    env["up"].status = 401
    evs = events(u1.post("/api/ai/chat", json={"message": "你好"}).text)
    err = [d for k, d in evs if k == "error"][0]["message"]
    assert "密钥" in err and "secret" not in err and evs[-1][1]["status"] == "error"
    env["up"].status = 200
    assert u1.post("/api/ai/chat", json={"message": "再问"}).status_code == 200  # 失败退回次数


def test_thinking_fallback_recorded(env, clients):
    admin, u1, _ = clients
    open_site(admin)
    env["up"].reject_effort = True
    evs = events(u1.post("/api/ai/chat", json={"message": "你好"}).text)
    assert evs[-1][1]["used"] == "auto"
    assert admin.get("/api/admin/ai").json()["source"]["thinking_used"] == "auto"
    n = len(env["up"].requests)
    u1.post("/api/ai/chat", json={"message": "再问"})
    assert len(env["up"].requests) == n + 1  # 记住退档结果，第二次不再试被拒的参数


def test_tool_round(env, clients):
    admin, u1, _ = clients
    open_site(admin)
    env["up"].tool_first = True
    evs = events(u1.post("/api/ai/chat", json={"message": "我学得怎么样"}).text)
    assert ("tool", {"name": "my_progress"}) in evs and evs[-1][1]["status"] == "done"
    last = env["up"].requests[-1]["messages"]
    tool_msg = [m for m in last if m["role"] == "tool"][0]
    assert tool_msg["content"].startswith("<<<DATA") and "已练题数" in tool_msg["content"]
    call = [m for m in last if m["role"] == "assistant"][0]
    assert call["reasoning_content"] == "先查数据"  # 同一轮工具往返回传思考内容
    assert call["tool_calls"][0]["extra_content"] == {"google": {"thought_signature": "sig1"}}  # Gemini 的签名原样带回


def test_reasoning_history_folded(env, clients):
    """DeepSeek 等：带工具时历史回答缺思考内容会 400。历史改成文字放进本次提问，第二问起工具照常、不退档。"""
    admin, u1, _ = clients
    assert admin.put("/api/admin/ai/source", json={**SITE, "provider": "deepseek"}).status_code == 200
    admin.put("/api/admin/ai/settings", json={"open_to_users": True, "allow_own": False, "per_user_daily": 30, "site_daily": 600})
    up = env["up"]
    up.strict_reasoning = up.tool_first = True
    sid = a_question(env["db"])
    for question in ("讲解这题", "依据哪一条"):
        evs = events(u1.post("/api/ai/chat", json={"message": question, "stable_id": sid}).text)
        assert ("tool", {"name": "my_progress"}) in evs and evs[-1][1]["status"] == "done", evs
    assert up.rejected == 0
    sent = up.requests[-1]["messages"]
    assert [m["role"] for m in sent] == ["system", "user", "assistant", "tool"]
    assert sent[1]["content"].startswith("（此前的对话，供参考）\n我：讲解这题") and sent[1]["content"].endswith("依据哪一条")
    src = admin.get("/api/admin/ai").json()["source"]
    assert src["tools"] is not False and src["thinking_used"] in (None, "medium")


def test_quota_rejection_leaves_no_conversation(env, clients):
    admin, u1, _ = clients
    open_site(admin, per_user_daily=0)
    assert u1.post("/api/ai/chat", json={"message": "你好"}).status_code == 429
    assert u1.get("/api/ai/conversations").json()["conversations"] == []


def test_grounding_counts_tool_results(env, clients, monkeypatch):
    """工具查到的条款号不算题库外。"""
    from app.services import ai_context
    admin, u1, _ = clients
    open_site(admin)
    env["up"].tool_first = True
    monkeypatch.setattr(ai_context, "run_tool", lambda conn, uid, name, args: ai_context.wrap("依据：配电安规 99.88.77"))
    evs = events(u1.post("/api/ai/chat", json={"message": "我学得怎么样"}).text)
    assert evs[-1][1]["grounding"]["status"] == "ok"


def test_history_starts_with_user(env, clients):
    admin, u1, _ = clients
    open_site(admin)
    conn = sqlite3.connect(env["db"])
    uid = conn.execute("SELECT id FROM users WHERE employee_no = 'U1'").fetchone()[0]
    cid = conn.execute("INSERT INTO ai_conversations (user_id, stable_id, title, created_at, updated_at) "
                       "VALUES (?, NULL, 't', '2026-01-01', '2026-01-01')", (uid,)).lastrowid
    for role, content, status in (("user", "问一", "done"), ("assistant", "", "error"), ("user", "问二", "done"),
                                  ("assistant", "答二", "partial")):
        conn.execute("INSERT INTO ai_messages (conversation_id, role, content, status, created_at) VALUES (?, ?, ?, ?, '2026-01-01')",
                     (cid, role, content or "失败", status))
    conn.commit()
    conn.close()
    u1.post("/api/ai/chat", json={"message": "问三", "conversation_id": cid})
    sent = env["up"].requests[-1]["messages"][1:]
    assert sent[0]["role"] == "user" and all(a["role"] != b["role"] for a, b in zip(sent, sent[1:]))
    assert sent[0]["content"] == "问一\n\n问二"


def test_stop_saves_partial(env, clients):
    admin, u1, _ = clients
    open_site(admin)
    from app.services import ai_chat, ai_client

    async def slow(request):
        async def body():
            yield b'data: {"choices":[{"delta":{"content":"\xe5\x89\x8d\xe5\x8d\x8a"}}]}\n\n'
            await asyncio.sleep(30)
            yield b"data: [DONE]\n\n"
        return httpx.Response(200, content=body(), headers={"content-type": "text/event-stream"})
    ai_client._transport = httpx.MockTransport(slow)
    conn = sqlite3.connect(env["db"])
    conn.row_factory = sqlite3.Row
    user = dict(conn.execute("SELECT * FROM users WHERE employee_no = 'U1'").fetchone())

    async def run():
        _, gen = await ai_chat.stream(user, {"message": "讲讲", "context": {}})
        async for chunk in gen:
            if b"event: delta" in chunk:
                break
        await gen.aclose()
    asyncio.run(run())
    row = conn.execute("SELECT content, status FROM ai_messages WHERE role = 'assistant'").fetchone()
    conn.close()
    assert (row["content"], row["status"]) == ("前半", "partial")


def _slow_upstream(pieces: int, gap: float, first_delay: float = 0):
    async def handler(request):
        async def body():
            await asyncio.sleep(first_delay)
            for _ in range(pieces):
                yield 'data: {"choices":[{"delta":{"content":"一段"}}]}\n\n'.encode()
                await asyncio.sleep(gap)
            yield b"data: [DONE]\n\n"
        return httpx.Response(200, content=body(), headers={"content-type": "text/event-stream"})
    return httpx.MockTransport(handler)


def _user_row(db: Path, no: str = "U1") -> dict:
    conn = sqlite3.connect(db)
    conn.row_factory = sqlite3.Row
    row = dict(conn.execute("SELECT * FROM users WHERE employee_no = ?", (no,)).fetchone())
    conn.close()
    return row


def _requests_today(db: Path) -> int:
    conn = sqlite3.connect(db)
    n = conn.execute("SELECT COALESCE(SUM(requests), 0) FROM ai_usage").fetchone()[0]
    conn.close()
    return n


def test_exam_started_midstream(env, clients, monkeypatch):
    """回答途中在别的标签页开考：停下，已输出的部分存为未完成。"""
    admin, u1, _ = clients
    open_site(admin)
    from app.services import ai_chat, ai_client
    monkeypatch.setattr(ai_client, "_transport", _slow_upstream(40, 0.05))
    monkeypatch.setattr(ai_chat, "EXAM_CHECK_SECONDS", 0)
    user = _user_row(env["db"])

    async def run():
        _, gen = await ai_chat.stream(user, {"message": "讲讲", "context": {}})
        names = []
        async for chunk in gen:
            names.append(chunk.split(b"\n", 1)[0])
            if chunk.startswith(b"event: delta") and names.count(b"event: delta") == 1:
                conn = sqlite3.connect(env["db"])
                conn.execute("PRAGMA foreign_keys = OFF")
                conn.execute("INSERT INTO attempts (user_id, paper_id, started_at, deadline_at, status) VALUES "
                             "(?, 999999, '2026-01-01T00:00:00+00:00', '2999-01-01T00:00:00+00:00', 'in_progress')", (user["id"],))
                conn.commit()
                conn.close()
        return names
    names = asyncio.run(run())
    assert b"event: error" in names and names[-1] == b"event: done" and names.count(b"event: delta") < 40
    conn = sqlite3.connect(env["db"])
    assert conn.execute("SELECT status FROM ai_messages WHERE role = 'assistant'").fetchone()[0] == "partial"
    conn.close()


def test_disconnect_before_first_read_refunds(env, clients, monkeypatch):
    """客户端刚连上就断开（事件流一次都没被读）：次数退回，也不会把本人锁在「上一个问题还在回答」。"""
    import gc
    admin, u1, _ = clients
    open_site(admin)
    from app.services import ai_chat, ai_client
    monkeypatch.setattr(ai_client, "_transport", _slow_upstream(5, 1, first_delay=2))  # 断开时上游还没出字
    user = _user_row(env["db"])

    async def run():
        _, gen = await ai_chat.stream(user, {"message": "讲讲", "context": {}})
        assert _requests_today(env["db"]) == 1
        del gen
        gc.collect()
        for _ in range(60):
            await asyncio.sleep(0.05)
            if not ai_chat._busy and _requests_today(env["db"]) == 0:
                break
    asyncio.run(run())
    assert not ai_chat._busy and _requests_today(env["db"]) == 0


def test_same_user_concurrent_requests(env, clients, monkeypatch):
    admin, u1, _ = clients
    open_site(admin)
    from app.services import ai_chat, ai_client
    from app.services.errors import ApiError
    monkeypatch.setattr(ai_client, "_transport", _slow_upstream(2, 0.2))
    user = _user_row(env["db"])

    async def run():
        results = await asyncio.gather(*(ai_chat.stream(user, {"message": "讲讲", "context": {}}) for _ in range(2)),
                                       return_exceptions=True)
        errors = [r for r in results if isinstance(r, ApiError)]
        assert len(errors) == 1 and errors[0].status == 429
        for r in results:
            if not isinstance(r, Exception):
                async for _ in r[1]:
                    pass
    asyncio.run(run())
    assert _requests_today(env["db"]) == 1


# ───────────────────────── Claude 原生协议 ─────────────────────────

def test_anthropic_stream_and_tool(env, clients, monkeypatch):
    from app.services import ai_client
    seen = []

    def handler(request):
        body = json.loads(request.content)
        seen.append((dict(request.headers), body))
        ev = lambda t, d: f"event: {t}\ndata: {json.dumps({'type': t, **d}, ensure_ascii=False)}\n\n"  # noqa: E731
        if body.get("tools") and not any(isinstance(m["content"], list) and m["content"][0].get("type") == "tool_result"
                                         for m in body["messages"]):
            out = (ev("message_start", {"message": {"usage": {"input_tokens": 50, "output_tokens": 1}}})
                   + ev("content_block_start", {"index": 0, "content_block": {"type": "thinking", "thinking": "", "signature": ""}})
                   + ev("content_block_delta", {"index": 0, "delta": {"type": "thinking_delta", "thinking": "查一下"}})
                   + ev("content_block_delta", {"index": 0, "delta": {"type": "signature_delta", "signature": "sig"}})
                   + ev("content_block_start", {"index": 1, "content_block": {"type": "tool_use", "id": "t1", "name": "my_progress", "input": {}}})
                   + ev("content_block_delta", {"index": 1, "delta": {"type": "input_json_delta", "partial_json": "{}"}})
                   + ev("message_delta", {"delta": {"stop_reason": "tool_use"}, "usage": {"output_tokens": 9}}))
        else:
            out = (ev("message_start", {"message": {"usage": {"input_tokens": 80, "output_tokens": 1}}})
                   + ev("content_block_start", {"index": 0, "content_block": {"type": "text", "text": ""}})
                   + ev("content_block_delta", {"index": 0, "delta": {"type": "text_delta", "text": "你练了不少"}})
                   + ev("message_delta", {"delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 12}})
                   + ev("message_stop", {}))
        return httpx.Response(200, content=out.encode(), headers={"content-type": "text/event-stream"})
    monkeypatch.setattr(ai_client, "_transport", httpx.MockTransport(handler))
    admin, u1, _ = clients
    admin.put("/api/admin/ai/source", json={**SITE, "provider": "anthropic", "base_url": "https://api.anthropic.com/v1", "thinking": "low"})
    admin.put("/api/admin/ai/settings", json={"open_to_users": True, "allow_own": False, "per_user_daily": 30, "site_daily": 600})
    evs = events(u1.post("/api/ai/chat", json={"message": "我学得怎么样"}).text)
    assert "".join(d["text"] for k, d in evs if k == "delta") == "你练了不少"
    headers, first = seen[0]
    assert headers["x-api-key"] == FAKE_KEY and headers["anthropic-version"]
    assert first["thinking"] == {"type": "adaptive", "display": "summarized"} and first["output_config"] == {"effort": "low"}
    assert isinstance(first["system"], str) and first["tools"][0]["input_schema"]
    back = seen[-1][1]["messages"]
    assistant = [m for m in back if m["role"] == "assistant"][-1]["content"]
    assert assistant[0] == {"type": "thinking", "thinking": "查一下", "signature": "sig"}  # 同一轮工具往返原样回传思考
    assert back[-1]["content"][0]["type"] == "tool_result"


def test_new_conversation_same_question(env, clients):
    """「新对话」：同一题开一段新的，原来那段留在历史里；再从这题打开进最近的一段。"""
    admin, u1, _ = clients
    open_site(admin)
    sid = a_question(env["db"])
    first = events(u1.post("/api/ai/chat", json={"message": "讲解这题", "stable_id": sid}).text)[0][1]["conversation_id"]
    again = events(u1.post("/api/ai/chat", json={"message": "再讲一遍", "stable_id": sid}).text)[0][1]["conversation_id"]
    fresh = events(u1.post("/api/ai/chat", json={"message": "换个问法", "stable_id": sid, "new_conversation": True}).text)[0][1]["conversation_id"]
    assert again == first and fresh != first
    assert u1.get(f"/api/ai/questions/{sid}").json()["id"] == fresh
    assert len([c for c in u1.get("/api/ai/conversations").json()["conversations"] if c["stable_id"] == sid]) == 2


def test_tool_summary_event_and_stored(env, clients):
    admin, u1, _ = clients
    open_site(admin)
    env["up"].tool_first = True
    evs = events(u1.post("/api/ai/chat", json={"message": "我学得怎么样"}).text)
    assert ("tool_done", {"summary": "查了你的学习概况"}) in evs
    conv = u1.get(f"/api/ai/conversations/{evs[0][1]['conversation_id']}").json()
    assert conv["messages"][-1]["meta"] == {"tools": ["查了你的学习概况"]}
    from app.services.ai_context import tool_summary
    assert tool_summary("search_questions", '{"keyword": "接地线"}', '[{"编号": 1}, {"编号": 2}]') == "查了题库：接地线，找到 2 题"


def test_weak_points_button_and_tool(env, clients, monkeypatch):
    """点「分析我的薄弱点」：统计直接进资料，不支持工具的来源也能用；模型自己调工具时同样给去练入口。入口随回答存下。"""
    from app.services import ai_context
    admin, u1, _ = clients
    open_site(admin)
    go = [{"type": "wrong", "label": "错题本 3 题"}]
    monkeypatch.setattr(ai_context, "weak_points", lambda conn, uid, bank: ({"建议先补（按顺序）": ["错题本 3 题"]}, go))
    evs = events(u1.post("/api/ai/chat", json={"message": "分析我的薄弱点", "context": {"kind": "weak"}}).text)
    assert evs[-1][1]["go"] == go and "错题本 3 题" in env["up"].requests[-1]["messages"][0]["content"]
    conv = u1.get(f"/api/ai/conversations/{evs[0][1]['conversation_id']}").json()
    assert conv["messages"][-1]["meta"] == {"go": go}
    # 普通提问不带
    evs = events(u1.post("/api/ai/chat", json={"message": "接地线怎么装"}).text)
    assert evs[-1][1]["go"] == [] and "薄弱点统计" not in env["up"].requests[-1]["messages"][0]["content"]
    # 模型自己调工具
    env["up"].tool_first = True
    env["up"].tool_name = "my_weak_points"
    evs = events(u1.post("/api/ai/chat", json={"message": "我哪里弱"}).text)
    assert ("tool_done", {"summary": "查了你的薄弱点"}) in evs and evs[-1][1]["go"] == go
