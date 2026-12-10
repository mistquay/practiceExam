-- 0008_user_soft_delete：用户软删除字段与索引（只增不删，保留历史成绩与审计记录）。

ALTER TABLE users ADD COLUMN deleted_at TEXT;
ALTER TABLE users ADD COLUMN deleted_by TEXT;

CREATE INDEX IF NOT EXISTS ix_users_deleted_at ON users (deleted_at);
CREATE INDEX IF NOT EXISTS ix_users_role_active ON users (role, active);
CREATE INDEX IF NOT EXISTS ix_users_team ON users (team);
