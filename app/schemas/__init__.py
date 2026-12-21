"""API 请求 DTO。"""
from .dto import (
    AuthorizationIn, BatchIn, BatchPatchIn, ChangePasswordIn, ExamStartIn, ExamSubmitIn, GradeIn,
    LoginIn, NoteIn, PracticeSubmitIn, ResponseItem, TemplatePatchIn, UserCreateIn, UserPatchIn,
)

__all__ = [
    "AuthorizationIn", "BatchIn", "BatchPatchIn", "ChangePasswordIn", "ExamStartIn", "ExamSubmitIn",
    "GradeIn", "LoginIn", "NoteIn", "PracticeSubmitIn", "ResponseItem", "TemplatePatchIn", "UserCreateIn", "UserPatchIn",
]
