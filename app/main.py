"""FastAPI 入口：路由装配、统一错误语义、服务端时间源、考试响应答案黑名单。

启动：/d/services/mamba_envs/ame/python.exe -m uvicorn app.main:app --host 0.0.0.0 --port 8000
"""
from __future__ import annotations

import asyncio
import json
from contextlib import asynccontextmanager, suppress

from fastapi import FastAPI, Request
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles

from app.config import STATIC_DIR
from app.routers import admin, ai, auth, banks, catalog, exams, favorites, notes, practice, records, reports, self_tests
from app.services.assets import (
    BUILD_ID,
    IMMUTABLE_HEADERS,
    INDEX_HTML_BYTES,
    NO_CACHE_HEADERS,
    resolve_static_file,
)
from app.services.bootstrap import bootstrap
from app.services.db import close_pool
from app.services.registration import cleanup_loop
from app.services.dto import forbidden_keys, forbidden_tokens
from app.services.errors import ApiError
from app.services.util import now_iso


@asynccontextmanager
async def lifespan(_app: FastAPI):
    bootstrap()
    cleanup_task = asyncio.create_task(cleanup_loop())
    try:
        yield
    finally:
        cleanup_task.cancel()
        with suppress(asyncio.CancelledError):
            await cleanup_task
        close_pool()


app = FastAPI(title="题库练习与考试", version="1.0", lifespan=lifespan)


@app.exception_handler(ApiError)
async def api_error_handler(_request: Request, exc: ApiError):
    return JSONResponse(status_code=exc.status, content={"detail": exc.detail})


@app.middleware("http")
async def server_time_and_answer_guard(request: Request, call_next):
    """① 下发 Server-Now 与 X-App-Build ② 统一 CDN 防缓存头 ③ 对 /api/exams/* 响应字节做黑名单扫描。"""
    response = await call_next(request)
    response.headers["Server-Now"] = now_iso()

    path = request.url.path
    if not path.startswith("/api/"):
        if path.startswith(f"/static/v/{BUILD_ID}/") or path.startswith("/static/fonts/"):
            for k, v in IMMUTABLE_HEADERS.items():
                response.headers.setdefault(k, v)
        else:
            for k, v in NO_CACHE_HEADERS.items():
                response.headers.setdefault(k, v)
        return response

    response.headers["X-App-Build"] = BUILD_ID
    for k, v in NO_CACHE_HEADERS.items():
        response.headers.setdefault(k, v)

    if not (path == "/api/exams" or path.startswith("/api/exams/")):
        return response

    body = b"".join([chunk async for chunk in response.body_iterator])
    hits = forbidden_tokens(body)
    if not hits:
        try:
            hits = forbidden_keys(json.loads(body.decode("utf-8")))
        except (ValueError, UnicodeDecodeError):
            hits = []
    if hits:
        # Fail closed：任何答案类字段/词出现在考试响应体里都不下发
        return JSONResponse(
            status_code=500,
            content={"detail": "考试接口响应含判分依据，已阻断下发"},
            headers={"Server-Now": now_iso(), "X-App-Build": BUILD_ID, **NO_CACHE_HEADERS},
        )
    headers = {
        k: v for k, v in response.headers.items()
        if k.lower() not in ("content-length", "content-encoding", "transfer-encoding")
    }
    return Response(content=body, status_code=response.status_code,
                    headers=headers, media_type=response.media_type)


# GZip 挂在最外层（Starlette 后加先执行）：先完成 /api/exams/* 原文安全扫描，再对大响应压缩传输。
app.add_middleware(GZipMiddleware, minimum_size=512)


@app.get("/", include_in_schema=False)
@app.get("/index.html", include_in_schema=False)
def serve_index():
    return Response(content=INDEX_HTML_BYTES, media_type="text/html; charset=utf-8", headers=NO_CACHE_HEADERS)


@app.get("/static/v/{build_id}/{asset_path:path}", include_in_schema=False)
def serve_versioned_static(build_id: str, asset_path: str):
    if build_id != BUILD_ID:
        # 旧版本资源返回 410，阻止旧页面动态加载到新版本文件导致模块错配，并触发前端自动刷新。
        return Response(status_code=410, content="Asset version expired", headers=NO_CACHE_HEADERS)
    target = resolve_static_file(asset_path)
    if target is None:
        return Response(status_code=404, content="Not Found", headers=NO_CACHE_HEADERS)
    return FileResponse(target, headers=IMMUTABLE_HEADERS)


app.include_router(auth.router)
app.include_router(banks.router)
app.include_router(catalog.router)
app.include_router(practice.router)
app.include_router(notes.router)
app.include_router(favorites.router)
app.include_router(records.router)
app.include_router(exams.router)
app.include_router(self_tests.router)
app.include_router(admin.router)
app.include_router(reports.router)
app.include_router(ai.router)
app.include_router(ai.admin_router)

# 兼容旧路径与直连静态文件访问；/ 与 /index.html 及 /static/v/{BUILD_ID}/* 已由上方显式路由优先接管
app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static-assets")
app.mount("/", StaticFiles(directory=str(STATIC_DIR), html=True), name="static")
