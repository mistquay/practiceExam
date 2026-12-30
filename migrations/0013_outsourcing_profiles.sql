-- 原方向的 person_category 必填，首次只选外包的用户无需创建原方向档案。
-- 按题库版本保存科目名，重新导入时通过名称解析当前科目 id。
CREATE TABLE user_outsourcing_profiles (
    user_id            INTEGER NOT NULL REFERENCES users(id),
    bank_version_id    INTEGER NOT NULL REFERENCES bank_versions(id),
    role               TEXT NOT NULL,
    subject_names_json TEXT NOT NULL,
    active             INTEGER NOT NULL CHECK (active IN (0, 1)),
    updated_at         TEXT NOT NULL,
    PRIMARY KEY (user_id, bank_version_id)
);
