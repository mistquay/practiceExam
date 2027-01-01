"""AI 对话：会话存取（只限本人）与一次提问的流式编排。

一次提问：查考试与次数 → 存提问 → 拼资料 → 调上游（最多 3 轮工具往返）→ 存回答（中途停止或断线存已输出部分，标未完成）。
后续轮次只带历史正文，不回放工具调用和思考内容。
"""
from __future__ import annotations

import asyncio
import json
import sqlite3
import time
from collections.abc import AsyncIterator
from typing import Any

import anyio
from starlette.concurrency import run_in_threadpool

from app.services import ai_client, ai_config, ai_context
from app.services.ai_providers import fold_history
from app.services.db import read_conn, write_tx
from app.services.errors import ApiError, bad_request, not_found
from app.services.util import now_iso

HISTORY_TURNS = 6
MAX_TOOL_ROUNDS = 3
PER_MINUTE = 6
EXAM_CHECK_SECONDS = 5  # 回答途中每隔几秒查一次是否开考
_SLOTS = asyncio.Semaphore(5)  # 全站同时最多 5 个回答
_busy: set[int] = set()
_recent: dict[int, list[float]] = {}


# ───────────────────────── 会话 ─────────────────────────

def _conversation(conn: sqlite3.Connection, user_id: int, conversation_id: int) -> sqlite3.Row:
    row = conn.execute("SELECT * FROM ai_conversations WHERE id = ? AND user_id = ?", (conversation_id, user_id)).fetchone()
    if row is None:
        raise not_found("对话不存在")
    return row


def _message_view(r: sqlite3.Row) -> dict[str, Any]:
    return {"id": r["id"], "role": r["role"], "content": r["content"], "status": r["status"],
            "grounding": json.loads(r["grounding"]) if r["grounding"] else None,
            "meta": json.loads(r["meta"]) if r["meta"] else None,
            "source": r["source"], "model": r["model"], "thinking_used": r["thinking_used"], "created_at": r["created_at"]}


def list_conversations(conn: sqlite3.Connection, user_id: int) -> list[dict[str, Any]]:
    return [dict(r) for r in conn.execute(
        "SELECT c.id, c.stable_id, c.title, c.updated_at, "
        "(SELECT COUNT(*) FROM ai_messages m WHERE m.conversation_id = c.id) AS messages "
        "FROM ai_conversations c WHERE c.user_id = ? ORDER BY c.updated_at DESC, c.id DESC LIMIT 200", (user_id,))]


def get_conversation(conn: sqlite3.Connection, user_id: int, conversation_id: int) -> dict[str, Any]:
    c = _conversation(conn, user_id, conversation_id)
    msgs = conn.execute("SELECT * FROM ai_messages WHERE conversation_id = ? ORDER BY id", (c["id"],)).fetchall()
    out = {"id": c["id"], "stable_id": c["stable_id"], "title": c["title"], "messages": [_message_view(m) for m in msgs]}
    q = ai_context.question(conn, c["stable_id"]) if c["stable_id"] else None
    out["question"] = ai_context.question_view(q) if q else None
    return out


def question_conversation(conn: sqlite3.Connection, user_id: int, stable_id: str) -> dict[str, Any]:
    q = ai_context.question(conn, stable_id)
    if q is None:
        raise not_found("题目不存在")
    c = conn.execute("SELECT id FROM ai_conversations WHERE user_id = ? AND stable_id = ? ORDER BY updated_at DESC, id DESC LIMIT 1",
                     (user_id, stable_id)).fetchone()  # 同一题可有多段，进最近的一段
    if c:
        return get_conversation(conn, user_id, c["id"])
    return {"id": None, "stable_id": stable_id, "title": q["stem"][:40], "messages": [], "question": ai_context.question_view(q)}


def delete_conversation(conn: sqlite3.Connection, user_id: int, conversation_id: int) -> None:
    with write_tx(conn):
        _conversation(conn, user_id, conversation_id)
        conn.execute("DELETE FROM ai_messages WHERE conversation_id = ?", (conversation_id,))
        conn.execute("DELETE FROM ai_conversations WHERE id = ?", (conversation_id,))


def clear_conversations(conn: sqlite3.Connection, user_id: int) -> int:
    with write_tx(conn):
        conn.execute("DELETE FROM ai_messages WHERE conversation_id IN (SELECT id FROM ai_conversations WHERE user_id = ?)",
                     (user_id,))
        return conn.execute("DELETE FROM ai_conversations WHERE user_id = ?", (user_id,)).rowcount


# ───────────────────────── 准备一次提问（同步，线程池里跑） ─────────────────────────

def _prepare(user, body: dict[str, Any]) -> dict[str, Any]:
    text = (body.get("message") or "").strip()
    if not text:
        raise bad_request("请输入问题")
    if len(text) > 2000:
        raise bad_request("问题太长了，请控制在 2000 字以内")
    ctx = body.get("context") if isinstance(body.get("context"), dict) else {}
    with read_conn() as conn:
        ai_context.require_no_exam(conn, user["id"])
        picked = ai_config.pick(conn, user)
        src = picked["source"]
        if src is None:
            raise ApiError(409, "现在没有可用的 AI 来源")
        key = ai_config.decrypt_key(src["owner"], src["base_url"], src["key_cipher"])
        at = now_iso()
        with write_tx(conn):
            if body.get("conversation_id"):
                conv = _conversation(conn, user["id"], int(body["conversation_id"]))
            elif body.get("stable_id"):
                sid = str(body["stable_id"])
                if ai_context.question(conn, sid) is None:
                    raise not_found("题目不存在")
                conv = None if body.get("new_conversation") else conn.execute(
                    "SELECT * FROM ai_conversations WHERE user_id = ? AND stable_id = ? ORDER BY updated_at DESC, id DESC LIMIT 1",
                    (user["id"], sid)).fetchone()
                if conv is None:
                    cid = conn.execute("INSERT INTO ai_conversations (user_id, stable_id, title, created_at, updated_at) "
                                       "VALUES (?, ?, ?, ?, ?)",
                                       (user["id"], sid, ai_context.question(conn, sid)["stem"][:40], at, at)).lastrowid
                    conv = conn.execute("SELECT * FROM ai_conversations WHERE id = ?", (cid,)).fetchone()
            else:
                cid = conn.execute("INSERT INTO ai_conversations (user_id, stable_id, title, created_at, updated_at) "
                                   "VALUES (?, NULL, ?, ?, ?)", (user["id"], text[:40], at, at)).lastrowid
                conv = conn.execute("SELECT * FROM ai_conversations WHERE id = ?", (cid,)).fetchone()
            row = ai_context.question(conn, conv["stable_id"]) if conv["stable_id"] else None
            page = ai_context.page_info(conn, user["id"], row, ctx)
            history = conn.execute(
                "SELECT role, content FROM ai_messages WHERE conversation_id = ? AND status != 'error' ORDER BY id DESC LIMIT ?",
                (conv["id"], HISTORY_TURNS * 2)).fetchall()[::-1]
            ai_config.reserve(conn, user["id"], picked["active"])
            conn.execute("INSERT INTO ai_messages (conversation_id, role, content, meta, created_at) VALUES (?, 'user', ?, ?, ?)",
                         (conv["id"], text, json.dumps(page, ensure_ascii=False) if page else None, at))
            conn.execute("UPDATE ai_conversations SET updated_at = ? WHERE id = ?", (at, conv["id"]))
        tools_on = (src["capabilities"].get("tools") is not False)
        # 点「分析我的薄弱点」：统计直接放进资料，不靠模型调工具（有的来源不支持工具）
        weak, go = None, []
        if ctx.get("kind") == "weak" and row is None and (bank := ai_context.active_bank(conn)):
            weak, go = ai_context.weak_points(conn, user["id"], bank)
        system, data = ai_context.build_system(conn, user["id"], row, page, tools_on, weak)
    # 停止、失败的轮次会让历史出现开头是回答或同角色相连，Claude 原生协议不收：去掉开头的回答，相连的合并
    messages: list[dict] = []
    for role, content in [(r["role"], r["content"][:2000]) for r in history] + [("user", text)]:
        if not messages and role != "user":
            continue
        if messages and messages[-1]["role"] == role:
            messages[-1]["content"] += "\n\n" + content
        else:
            messages.append({"role": role, "content": content})
    if fold_history(src["provider"]) and len(messages) > 1:
        # 这几家要求历史回答原样带回思考内容（DeepSeek 带工具时缺了直接 400），而思考不入库：
        # 以前的问答改成文字放进本次提问，不再以 assistant 消息出现；本轮内的工具往返照常回传思考内容
        past = "\n\n".join(f"{'我' if m['role'] == 'user' else 'AI'}：{m['content']}" for m in messages[:-1])
        messages = [{"role": "user", "content": f"（此前的对话，供参考）\n{past}\n\n（现在的问题）\n{messages[-1]['content']}"}]
    return {"user_id": user["id"], "conversation_id": conv["id"], "src": src, "key": key, "kind": picked["active"],
            "label": picked["label"], "system": system, "data": data, "messages": messages, "tools_on": tools_on, "go": go,
            "has_basis": bool(row is not None and (row["basis"] or row["analysis"])), "is_admin_site": picked["active"] == "site"}


def _finish(p: dict[str, Any], text: str, status: str, state: dict[str, Any], grounding: dict | None,
            error: str | None = None) -> dict[str, Any]:
    """记用量并存回答。一个字都没拿到：失败就存一条失败说明，用户自己停止就不存。"""
    at = now_iso()
    content = text or (error if status == "error" else "")
    usage = state.get("usage", (0, 0))
    meta = {k: p[k] for k in ("tools", "go") if p.get(k)}  # 查了什么、去练入口，历史对话里照样显示
    with read_conn() as conn:
        ai_config.settle(conn, p["user_id"], p["kind"], refund=not text, failed=status == "error",
                         input_tokens=usage[0], output_tokens=usage[1])
        msg_id = None
        if content:
            with write_tx(conn):
                msg_id = conn.execute(
                    "INSERT INTO ai_messages (conversation_id, role, content, status, grounding, meta, source, model, thinking_used, "
                    "input_tokens, output_tokens, created_at) VALUES (?, 'assistant', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (p["conversation_id"], content, status, json.dumps(grounding, ensure_ascii=False) if grounding else None,
                     json.dumps(meta, ensure_ascii=False) if meta else None,
                     p["kind"], p["src"]["model"], state.get("used"), usage[0], usage[1], at)).lastrowid
                conn.execute("UPDATE ai_conversations SET updated_at = ? WHERE id = ?", (at, p["conversation_id"]))
        first = p.get("first")  # 只按第一轮记退档：工具往返后的轮次被拒不代表这个模型不支持
        if first:
            level = p["src"]["thinking"]
            known = p["src"]["capabilities"].get("thinking", {}).get(level, {}).get("index")
            patch: dict[str, Any] = {}
            if known != first["ladder"]:
                patch["thinking"] = {level: {"index": first["ladder"], "used": first["used"]}}
            if p["tools_on"] and not first["tools_ok"]:
                patch["tools"] = False
            if patch:
                ai_config.save_capabilities(conn, p["src"]["owner"], p["src"], patch)
        left = ai_config.remaining(conn, p["user_id"], ai_config.settings(conn)) if p["kind"] == "site" else None
    return {"message_id": msg_id, "remaining": left}


def _tool_call(user_id: int, name: str, arguments: str) -> str:
    with read_conn() as conn:
        return ai_context.run_tool(conn, user_id, name, arguments)


def _weak_go(user_id: int) -> list[dict[str, Any]]:
    with read_conn() as conn:
        return ai_context.weak_points(conn, user_id, ai_context.active_bank(conn))[1]


def _rate_check(user_id: int) -> None:
    now = time.monotonic()
    recent = [t for t in _recent.get(user_id, []) if now - t < 60]
    if len(recent) >= PER_MINUTE:
        raise ApiError(429, "问得太快了，请过一分钟再问")
    recent.append(now)
    _recent[user_id] = recent


# ───────────────────────── 流式编排 ─────────────────────────

def _sse(event: str, data: Any) -> bytes:
    return f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n".encode()


async def stream(user, body: dict[str, Any]) -> tuple[dict[str, Any], AsyncIterator[bytes]]:
    """先同步完成校验（失败直接抛 ApiError 返回 JSON），再返回事件流。"""
    uid = user["id"]
    if uid in _busy:
        raise ApiError(429, "上一个问题还在回答，请稍等")
    _rate_check(uid)
    _busy.add(uid)  # 在第一个 await 之前占上，同一人并发的请求过不来
    try:
        p = await run_in_threadpool(_prepare, user, body)
        events = _events(p)
        # 先让事件流跑到第一条：之后客户端即使马上断开，事件流的 finally 也会执行（退回次数、解除占用）
        first = await anext(events)
    except BaseException:
        _busy.discard(uid)
        raise
    return p, _chain(first, events)


async def _chain(first: bytes, rest: AsyncIterator[bytes]) -> AsyncIterator[bytes]:
    yield first
    async for chunk in rest:
        yield chunk


def _exam_started(user_id: int) -> bool:
    with read_conn() as conn:
        return ai_context.ongoing_exam(conn, user_id) is not None


async def _events(p: dict[str, Any]) -> AsyncIterator[bytes]:
    anthropic = ai_config.is_anthropic(p["src"])
    allow_private = p["src"]["owner"] is None
    state: dict[str, Any] = {}
    text, status, error = "", "partial", None
    queue: asyncio.Queue = asyncio.Queue()

    async def produce() -> None:
        nonlocal text, status, error
        messages = list(p["messages"])
        try:
            async with _SLOTS:
                for round_no in range(MAX_TOOL_ROUNDS + 1):
                    tools = ai_context.TOOLS if p["tools_on"] and round_no < MAX_TOOL_ROUNDS else None
                    async for kind, piece in ai_client.stream_round(p["src"], p["key"], system=p["system"], messages=messages,
                                                                    tools=tools, allow_private=allow_private, state=state):
                        if kind == "text":
                            text += piece
                        await queue.put((kind, piece))
                    if round_no == 0:
                        p["first"] = {"ladder": state["ladder"], "used": state["used"], "tools_ok": state["tools_ok"]}
                    if not state.get("tool_calls") or tools is None:
                        break
                    messages.append(state["assistant"])
                    results = []
                    for call in state["tool_calls"]:
                        await queue.put(("tool", call["name"]))
                        result = await run_in_threadpool(_tool_call, p["user_id"], call["name"], call["arguments"])
                        results.append(result)
                        if call["name"] == "my_weak_points":
                            p["go"] = await run_in_threadpool(_weak_go, p["user_id"])
                        summary = ai_context.tool_summary(call["name"], call["arguments"], result)
                        p.setdefault("tools", []).append(summary)
                        await queue.put(("tool_done", summary))
                    messages.extend(ai_client.tool_results(anthropic, state, results))
                    p["data"] += "\n" + "\n".join(results)  # 工具查到的依据也算题库资料，条款核对时认
                    if text:
                        text += "\n\n"
            status = "done"
        except ai_client.AiError as exc:
            status, error = ("error" if not text else "partial"), str(exc)
            await queue.put(("error", error))
        except ApiError as exc:
            status, error = ("error" if not text else "partial"), exc.detail
            await queue.put(("error", error))
        finally:
            await queue.put(None)

    task = asyncio.create_task(produce())
    try:
        yield _sse("start", {"conversation_id": p["conversation_id"], "source": p["label"], "model": p["src"]["model"]})
        next_check = time.monotonic() + EXAM_CHECK_SECONDS
        while True:
            try:
                item = await asyncio.wait_for(queue.get(), timeout=15)
            except TimeoutError:
                item = "ping"
            if time.monotonic() >= next_check:
                # 回答途中开考（另一个标签页）：停下，已输出的部分照存
                next_check = time.monotonic() + EXAM_CHECK_SECONDS
                if await run_in_threadpool(_exam_started, p["user_id"]):
                    task.cancel()
                    status, error = ("error" if not text else "partial"), ai_context.EXAM_LOCKED
                    yield _sse("error", {"message": error})
                    break
            if item == "ping":
                yield b": ping\n\n"
                continue
            if item is None:
                break
            kind, value = item
            if kind == "text":
                yield _sse("delta", {"text": value})
            elif kind == "reasoning":
                yield _sse("reasoning", {"text": value})
            elif kind == "tool":
                yield _sse("tool", {"name": value})
            elif kind == "tool_done":
                yield _sse("tool_done", {"summary": value})
            elif kind == "error":
                yield _sse("error", {"message": value})
        grounding = ai_context.grounding(text, p["data"], p["has_basis"]) if text else None
        with anyio.CancelScope(shield=True):
            done = await run_in_threadpool(_finish, p, text.strip(), status, state, grounding, error)
        p["saved"] = True  # 先记已存：下面这条发不出去（客户端已断开）时不要再存一遍
        yield _sse("done", {"status": status, "grounding": grounding, "used": state.get("used"), "go": p["go"], **done})
    finally:
        _busy.discard(p["user_id"])
        if not task.done():
            task.cancel()
        if not p.get("saved"):
            # 用户停止或断线：已输出的部分照存，标未完成
            with anyio.CancelScope(shield=True):
                grounding = ai_context.grounding(text, p["data"], p["has_basis"]) if text else None
                await run_in_threadpool(_finish, p, text.strip(), "partial", state, grounding)
