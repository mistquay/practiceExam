-- 0010：题目笔记（只增不删）。
-- 按题目身份 stable_id（规范化题干 + 选项指纹）记录：同一题在多个题库版本 / 人员目录 / 源文件里重复出现时共用一条笔记。
-- 每个用户每题一条，user_id 严格隔离。

CREATE TABLE question_notes (
    user_id    INTEGER NOT NULL REFERENCES users(id),
    stable_id  TEXT    NOT NULL REFERENCES questions(stable_id),
    content    TEXT    NOT NULL,
    created_at TEXT    NOT NULL,
    updated_at TEXT    NOT NULL,
    PRIMARY KEY (user_id, stable_id)
);
