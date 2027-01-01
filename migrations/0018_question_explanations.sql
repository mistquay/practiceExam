-- 0018：题目原因说明（只增不删）：不能选的选项错在哪、判断题错在哪或要点、记忆点。
-- 按 stable_id + version_hash 对应到题目的具体版本，题目改过就对不上，不再显示；不改题库原有的答案、解析、依据。
-- 内容由 python -m etl explanations 导入。不设外键：说明先于题目入库也能导入。

CREATE TABLE question_explanations (
    stable_id    TEXT NOT NULL,
    version_hash TEXT NOT NULL,
    reasons      TEXT NOT NULL,  -- JSON：[{"keys": ["A", "D"], "reason": "……"}]
    tip          TEXT NOT NULL,  -- 记忆点，没有为空串
    PRIMARY KEY (stable_id, version_hash)
) WITHOUT ROWID;
