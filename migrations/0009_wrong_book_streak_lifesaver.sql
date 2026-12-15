-- 0009：错题本连续答对计数 + 模拟考试保命题否决规则（只增不删）。
-- correct_streak：连续答对次数，达到 EXAM_WRONG_BOOK_MASTER_STREAK 即移出错题本；老错题从 0 开始，不回填。
-- lifesaver_rule：本场考试是否启用「保命题答错即 0 分」；历史考试默认 0，不重算。
-- lifesaver_wrong：触发 0 分的保命题 stable_id 列表（JSON），为空表示未触发。

ALTER TABLE wrong_book ADD COLUMN correct_streak INTEGER NOT NULL DEFAULT 0;

ALTER TABLE attempts ADD COLUMN lifesaver_rule INTEGER NOT NULL DEFAULT 0;
ALTER TABLE attempts ADD COLUMN lifesaver_wrong TEXT;
