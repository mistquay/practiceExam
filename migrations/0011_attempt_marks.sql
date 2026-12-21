-- 0011：考试中标记不确定的题（只增不删）。
-- 按考试实例 attempt 记录，仅供本人交卷前回头检查、交卷后回看；不参与判分。

CREATE TABLE attempt_marks (
    attempt_id INTEGER NOT NULL REFERENCES attempts(id),
    stable_id  TEXT    NOT NULL,
    created_at TEXT    NOT NULL,
    PRIMARY KEY (attempt_id, stable_id)
);
