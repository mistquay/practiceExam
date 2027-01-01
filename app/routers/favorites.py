from __future__ import annotations

import sqlite3

from fastapi import APIRouter, Depends

from app.services import favorites as favorite_service
from .deps import current_user, get_conn

router = APIRouter(prefix="/api/favorites", tags=["favorites"])


@router.get("")
def list_favorites(user=Depends(current_user), conn: sqlite3.Connection = Depends(get_conn)):
    """收藏列表，含答案与解析；只有收藏页和「看题」用。"""
    return {"items": favorite_service.list_favorites(conn, user)}


@router.get("/ids")
def favorite_ids(user=Depends(current_user), conn: sqlite3.Connection = Depends(get_conn)):
    """各页面星标状态（含考试作答页）：只有题目编号，不带任何题目内容。"""
    return {"ids": favorite_service.favorite_ids(conn, user)}


@router.put("/{stable_id}")
def add_favorite(stable_id: str, user=Depends(current_user), conn: sqlite3.Connection = Depends(get_conn)):
    favorite_service.add_favorite(conn, user, stable_id)
    return {"ok": True}


@router.delete("/{stable_id}")
def remove_favorite(stable_id: str, user=Depends(current_user), conn: sqlite3.Connection = Depends(get_conn)):
    favorite_service.remove_favorite(conn, user, stable_id)
    return {"ok": True}
