-- 0014：邀请码有效期（只增不删）。expires_at 为空表示不限期，旧版本忽略此列照常运行。
ALTER TABLE invite_codes ADD COLUMN expires_at TEXT;
