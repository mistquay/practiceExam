-- 0017：题目收藏（只增不删）。
-- 按题目身份 stable_id 记录，与题目笔记（0010）同一口径：同一题在多个题库版本 / 源文件里重复出现时只算一条。
-- 每个用户每题一条，user_id 严格隔离。

CREATE TABLE question_favorites (
    user_id    INTEGER NOT NULL REFERENCES users(id),
    stable_id  TEXT    NOT NULL REFERENCES questions(stable_id),
    created_at TEXT    NOT NULL,
    PRIMARY KEY (user_id, stable_id)
);
