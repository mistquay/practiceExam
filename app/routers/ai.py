"""AI 答疑接口。放在 /api/ai，不挂 /api/exams（那里的响应会被整体缓冲扫描答案黑名单，流式会被拦）。

用户接口在服务器端每次检查「有没有未交卷的考试」，有就 423，换页面、换设备都绕不过去。
管理端接口在 /api/admin/ai，只管配置和用量，看不到对话内容。
"""
from __future__ import annotations

import sqlite3

from fastapi import APIRouter, Depends, Query, Request
from fastapi.responses import StreamingResponse
from starlette.concurrency import run_in_threadpool

from app.config import COOKIE_NAME
from app.schemas import AiChatIn, AiPreferIn, AiSettingsIn, AiSourceIn
from app.services import ai_chat, ai_client, ai_config, ai_context
from app.services.ai_providers import LEVEL_LABELS, LEVELS
from app.services.auth import actor_of, user_by_token
from app.services.db import read_conn
from app.services.errors import ApiError, bad_request, unauthorized
from .deps import admin_user, current_user, get_conn

router = APIRouter(prefix="/api/ai", tags=["ai"])
admin_router = APIRouter(prefix="/api/admin/ai", tags=["admin"])

SSE_HEADERS = {"Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no"}


def _levels() -> list[dict]:
    return [{"value": v, "label": LEVEL_LABELS[v]} for v in LEVELS]


def _ai_error(exc: ai_client.AiError) -> ApiError:
    return ApiError(400 if exc.kind == "blocked" else 502, str(exc))


# ───────────────────────── 用户：状态与来源 ─────────────────────────

@router.get("/status")
def status(user=Depends(current_user), conn: sqlite3.Connection = Depends(get_conn)):
    """入口是否显示、当前来源、剩余次数。考试中返回 locked，前端据此隐藏入口。"""
    picked = ai_config.pick(conn, user)
    exam = ai_context.ongoing_exam(conn, user["id"])
    visible = picked["site_ok"] or picked["own_allowed"]
    return {
        "visible": visible,
        "locked": exam is not None,
        "deadline_at": exam["deadline_at"] if exam else None,
        "ready": picked["active"] is not None,
        "source": picked["label"],
        "model": picked["source"]["model"] if picked["source"] else None,
        "remaining": ai_config.remaining(conn, user["id"], picked["settings"]) if picked["active"] == "site" else None,
        "site_ok": picked["site_ok"],
        "own_allowed": picked["own_allowed"],
        "prefer_own": picked["prefer_own"],
        "own": ai_config.public_view(ai_config.source(conn, user["id"])) if picked["own_allowed"] else None,
    }


@router.get("/my-source")
def my_source(user=Depends(current_user), conn: sqlite3.Connection = Depends(get_conn)):
    ai_context.require_no_exam(conn, user["id"])
    ai_config.require_own_allowed(conn, user)
    return {"source": ai_config.public_view(ai_config.source(conn, user["id"])),
            "presets": ai_config.presets(), "levels": _levels(), "key_ready": ai_config.master_key_ready()}


async def _own_form(user, body: AiSourceIn) -> dict:
    form = ai_config.check_form(body.model_dump())
    try:
        await ai_client.check_public_url(form["base_url"])
    except ai_client.AiError as exc:
        raise _ai_error(exc) from None
    return form


@router.put("/my-source")
async def save_my_source(body: AiSourceIn, user=Depends(current_user)):
    def guard(conn):
        ai_context.require_no_exam(conn, user["id"])
        ai_config.require_own_allowed(conn, user)
    await _with_conn(guard)
    await _own_form(user, body)
    return await _with_conn(lambda conn: ai_config.save_source(conn, actor_of(user), user["id"], body.model_dump()))


@router.delete("/my-source")
def delete_my_source(user=Depends(current_user), conn: sqlite3.Connection = Depends(get_conn)):
    ai_context.require_no_exam(conn, user["id"])
    ai_config.delete_source(conn, actor_of(user), user["id"])
    return {"ok": True}


@router.put("/my-source/prefer")
def prefer_my_source(body: AiPreferIn, user=Depends(current_user), conn: sqlite3.Connection = Depends(get_conn)):
    ai_context.require_no_exam(conn, user["id"])
    ai_config.set_prefer(conn, user["id"], body.prefer_own)
    return {"ok": True}


@router.post("/my-source/models")
async def my_models(body: AiSourceIn, user=Depends(current_user)):
    await _with_conn(lambda conn: (ai_context.require_no_exam(conn, user["id"]), ai_config.require_own_allowed(conn, user)))
    form = await _own_form(user, body.model_copy(update={"model": body.model or "-"}))
    key = await _with_conn(lambda conn: ai_config.resolve_key(conn, user["id"], form))
    return await _models(form, key, allow_private=False)


@router.post("/my-source/test")
async def test_my_source(body: AiSourceIn, user=Depends(current_user)):
    await _with_conn(lambda conn: (ai_context.require_no_exam(conn, user["id"]), ai_config.require_own_allowed(conn, user)))
    form = await _own_form(user, body)
    return await _test(user["id"], form, allow_private=False)


# ───────────────────────── 用户：对话 ─────────────────────────

@router.get("/conversations")
def conversations(user=Depends(current_user), conn: sqlite3.Connection = Depends(get_conn)):
    ai_context.require_no_exam(conn, user["id"])
    return {"conversations": ai_chat.list_conversations(conn, user["id"])}


@router.get("/conversations/{conversation_id}")
def conversation(conversation_id: int, user=Depends(current_user), conn: sqlite3.Connection = Depends(get_conn)):
    ai_context.require_no_exam(conn, user["id"])
    return ai_chat.get_conversation(conn, user["id"], conversation_id)


@router.delete("/conversations/{conversation_id}")
def delete_conversation(conversation_id: int, user=Depends(current_user), conn: sqlite3.Connection = Depends(get_conn)):
    ai_context.require_no_exam(conn, user["id"])
    ai_chat.delete_conversation(conn, user["id"], conversation_id)
    return {"ok": True}


@router.delete("/conversations")
def clear_conversations(user=Depends(current_user), conn: sqlite3.Connection = Depends(get_conn)):
    ai_context.require_no_exam(conn, user["id"])
    return {"deleted": ai_chat.clear_conversations(conn, user["id"])}


@router.get("/questions/{stable_id}")
def question_conversation(stable_id: str, user=Depends(current_user), conn: sqlite3.Connection = Depends(get_conn)):
    """某道题的对话（没有就返回空对话和题目），面板打开时用。"""
    ai_context.require_no_exam(conn, user["id"])
    return ai_chat.question_conversation(conn, user["id"], stable_id)


def _stream_user(request: Request):
    """流式接口不用 get_conn：依赖里的连接会被占到整个回答结束。"""
    with read_conn() as conn:
        user = user_by_token(conn, request.cookies.get(COOKIE_NAME))
    if user is None:
        raise unauthorized("登录已失效，请重新登录")
    return dict(user)


@router.post("/chat")
async def chat(body: AiChatIn, user=Depends(_stream_user)):
    _, events = await ai_chat.stream(user, body.model_dump())
    return StreamingResponse(events, media_type="text/event-stream", headers=SSE_HEADERS)


# ───────────────────────── 管理端 ─────────────────────────

@admin_router.get("")
def admin_view(admin=Depends(admin_user), conn: sqlite3.Connection = Depends(get_conn)):
    return {"settings": ai_config.settings(conn), "source": ai_config.public_view(ai_config.source(conn, None)),
            "presets": ai_config.presets(), "levels": _levels(), "key_ready": ai_config.master_key_ready()}


@admin_router.put("/settings")
def admin_settings(body: AiSettingsIn, admin=Depends(admin_user), conn: sqlite3.Connection = Depends(get_conn)):
    return ai_config.update_settings(conn, actor_of(admin), body.model_dump())


@admin_router.put("/source")
def admin_source(body: AiSourceIn, admin=Depends(admin_user), conn: sqlite3.Connection = Depends(get_conn)):
    return ai_config.save_source(conn, actor_of(admin), None, body.model_dump())


@admin_router.post("/models")
async def admin_models(body: AiSourceIn, admin=Depends(admin_user)):
    form = ai_config.check_form(body.model_copy(update={"model": body.model or "-"}).model_dump())
    key = await _with_conn(lambda conn: ai_config.resolve_key(conn, None, form))
    return await _models(form, key, allow_private=True)


@admin_router.post("/test")
async def admin_test(body: AiSourceIn, admin=Depends(admin_user)):
    return await _test(None, ai_config.check_form(body.model_dump()), allow_private=True)


@admin_router.get("/usage")
def admin_usage(days: int = Query(7, ge=1, le=90), admin=Depends(admin_user), conn: sqlite3.Connection = Depends(get_conn)):
    return {"days": days, "rows": ai_config.usage(conn, days)}


# ───────────────────────── 共用 ─────────────────────────

async def _with_conn(fn):
    def run():
        with read_conn() as conn:
            return fn(conn)
    return await run_in_threadpool(run)


async def _models(form: dict, key: str | None, *, allow_private: bool) -> dict:
    try:
        return {"models": await ai_client.list_models(form, key, allow_private=allow_private)}
    except ai_client.AiError as exc:
        raise _ai_error(exc) from None


_testing: set = set()


async def _test(owner: int | None, form: dict, *, allow_private: bool) -> dict:
    """测试连接：同一归属同时只跑一个；测的正是已保存的来源时，把结果记下来。"""
    slot = owner or "site"
    if slot in _testing:
        raise bad_request("上一次测试还没结束")
    _testing.add(slot)
    try:
        key = await _with_conn(lambda conn: ai_config.resolve_key(conn, owner, form))
        src = {**form, "owner": owner, "capabilities": {}}
        result = await ai_client.test_source(src, key, allow_private=allow_private)
    finally:
        _testing.discard(slot)
    if result["caps"]:
        caps = {**result["caps"], "tested_at": ai_config.local_day()}

        def store(conn):
            saved = ai_config.source(conn, owner)
            if saved and (saved["thinking"], saved["provider"], saved["base_url"], saved["model"]) == \
                    (form["thinking"], form["provider"], form["base_url"], form["model"]):
                ai_config.save_capabilities(conn, owner, saved, caps)
        await _with_conn(store)
    return {"ok": result["caps"] is not None, "steps": result["steps"]}
