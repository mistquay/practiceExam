"""题库文件目录与「我的方向」（人员类别 + 子专业）。登录即可用，与考试授权无关。"""
from __future__ import annotations

import sqlite3

from fastapi import APIRouter, Depends
from pydantic import StrictInt

from app.schemas.dto import StrictDto
from app.services import overview, subjects
from app.services.practice import active_bank_id
from .deps import current_user, get_conn

router = APIRouter(tags=["catalog"])


class ProfileIn(StrictDto):
    bank_id: StrictInt | None = None
    person_category: str
    specialty_code: str | None = None


@router.get("/api/catalog")
def catalog(bank_id: int | None = None, user=Depends(current_user), conn: sqlite3.Connection = Depends(get_conn)):
    return subjects.catalog(conn, user, active_bank_id(conn, bank_id))


@router.get("/api/me/overview")
def get_overview(bank_id: int | None = None, user=Depends(current_user),
                 conn: sqlite3.Connection = Depends(get_conn)):
    return overview.overview(conn, user, active_bank_id(conn, bank_id))


@router.get("/api/me/profile")
def get_profile(bank_id: int | None = None, user=Depends(current_user),
                conn: sqlite3.Connection = Depends(get_conn)):
    bank = active_bank_id(conn, bank_id)
    return {"bank_id": bank, "profile": subjects.get_profile(conn, user, bank),
            "options": subjects.profile_options(conn, bank)}


@router.put("/api/me/profile")
def put_profile(body: ProfileIn, user=Depends(current_user), conn: sqlite3.Connection = Depends(get_conn)):
    bank = active_bank_id(conn, body.bank_id)
    profile = subjects.save_profile(conn, user, bank, body.person_category, body.specialty_code)
    return {"bank_id": bank, "profile": profile}


@router.get("/api/me/scope")
def scope_preview(person_category: str, specialty_code: str | None = None, bank_id: int | None = None,
                  _user=Depends(current_user), conn: sqlite3.Connection = Depends(get_conn)):
    """选方向时的范围预览：题库文件数与去重题数。"""
    return subjects.scope_summary(conn, active_bank_id(conn, bank_id), person_category, specialty_code)
