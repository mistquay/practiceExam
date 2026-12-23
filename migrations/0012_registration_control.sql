-- 0012：管理员控制注册方式（只增不删）。
-- app_settings 无行即默认值：registration_mode=open（开放注册）、max_users 不限。
-- 邀请码可多次使用，users.invite_code_id 记录谁用了哪张码。

CREATE TABLE app_settings (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    updated_by TEXT NOT NULL
);

CREATE TABLE invite_codes (
    id         INTEGER PRIMARY KEY,
    code       TEXT    NOT NULL UNIQUE,
    max_uses   INTEGER NOT NULL DEFAULT 1 CHECK (max_uses >= 1),
    used_count INTEGER NOT NULL DEFAULT 0,
    note       TEXT    NOT NULL DEFAULT '',
    created_by TEXT    NOT NULL,
    created_at TEXT    NOT NULL,
    revoked_at TEXT
);

ALTER TABLE users ADD COLUMN invite_code_id INTEGER REFERENCES invite_codes(id);
