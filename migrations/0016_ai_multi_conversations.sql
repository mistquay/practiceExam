-- 0016：同一道题可以有多段 AI 对话（面板里的「新对话」）。只去掉「每人每题一条」的唯一约束，不动已有数据。
-- 旧版本按 user_id + stable_id 取对话时取到其中一条，照常运行。
DROP INDEX ux_ai_conversations_question;
CREATE INDEX ix_ai_conversations_question ON ai_conversations (user_id, stable_id, updated_at);
