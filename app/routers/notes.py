from __future__ import annotations

import sqlite3

from fastapi import APIRouter, Depends

from app.schemas import NoteIn
from app.services import notes as note_service
from .deps import current_user, get_conn

# 不挂在 /api/exams 下：笔记是用户自由文本，可能含「答案」等词，会被考试响应黑名单误拦
router = APIRouter(prefix="/api/notes", tags=["notes"])


@router.get("")
def list_notes(user=Depends(current_user), conn: sqlite3.Connection = Depends(get_conn)):
    return {"notes": note_service.list_notes(conn, user)}


@router.get("/questions")
def list_note_questions(user=Depends(current_user), conn: sqlite3.Connection = Depends(get_conn)):
    """笔记题库，含答案与解析；只有笔记页和「看题」用。"""
    return {"items": note_service.list_note_questions(conn, user)}


@router.put("/{stable_id}")
def save_note(stable_id: str, body: NoteIn, user=Depends(current_user),
              conn: sqlite3.Connection = Depends(get_conn)):
    return note_service.save_note(conn, user, stable_id, body.content)


@router.delete("/{stable_id}")
def delete_note(stable_id: str, user=Depends(current_user), conn: sqlite3.Connection = Depends(get_conn)):
    note_service.delete_note(conn, user, stable_id)
    return {"ok": True}
