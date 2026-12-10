-- 0007_perf_indexes：高频查询复合索引与覆盖索引（只增不删，幂等）。

CREATE INDEX IF NOT EXISTS ix_practice_records_user_bank_id
    ON practice_records (user_id, bank_version_id, id);

CREATE INDEX IF NOT EXISTS ix_practice_records_user_stable
    ON practice_records (user_id, stable_id);

CREATE INDEX IF NOT EXISTS ix_wrong_book_user_bank
    ON wrong_book (user_id, bank_version_id, last_wrong_at DESC);

CREATE INDEX IF NOT EXISTS ix_question_tags_bank_type_val
    ON question_tags (bank_version_id, tag_type, tag_value, stable_id);

CREATE INDEX IF NOT EXISTS ix_question_versions_bank_retired_qtype
    ON question_versions (bank_version_id, retired, qtype, id);

CREATE INDEX IF NOT EXISTS ix_attempts_user_mode_sub
    ON attempts (user_id, exam_mode, submitted_at DESC);

CREATE INDEX IF NOT EXISTS ix_papers_replay
    ON papers (template_id, template_version, bank_version_id, seed);

CREATE INDEX IF NOT EXISTS ix_audit_logs_action_target
    ON audit_logs (action, target);

CREATE INDEX IF NOT EXISTS ix_users_employee_nocase
    ON users (employee_no COLLATE NOCASE);
