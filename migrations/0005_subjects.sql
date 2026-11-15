-- 科目层：源工作表按去编号后的文件名合并为科目；人员目录关系即该人员的大纲。只增不删。
CREATE TABLE subjects (
    id              INTEGER PRIMARY KEY,
    bank_version_id INTEGER NOT NULL REFERENCES bank_versions(id),
    name            TEXT    NOT NULL,
    category        TEXT    NOT NULL,
    domain          TEXT,
    sort_order      INTEGER NOT NULL DEFAULT 0,
    UNIQUE (bank_version_id, name)
);

-- 每个源工作表只属于一个科目；person_category/syllabus_kind 来自所在人员目录（core=必学，elective=专业自选）。
CREATE TABLE subject_sources (
    source_file_id  INTEGER PRIMARY KEY REFERENCES source_files(id),
    subject_id      INTEGER NOT NULL REFERENCES subjects(id),
    person_category TEXT,
    syllabus_kind   TEXT CHECK (syllabus_kind IS NULL OR syllabus_kind IN ('core', 'elective'))
);
CREATE INDEX ix_subject_sources_subject ON subject_sources (subject_id);
CREATE INDEX ix_subject_sources_person ON subject_sources (person_category, syllabus_kind);

-- 用户的学习方向（人员类别 + 专业自选科目），按题库版本分别保存。
CREATE TABLE user_study_profiles (
    user_id             INTEGER NOT NULL REFERENCES users(id),
    bank_version_id     INTEGER NOT NULL REFERENCES bank_versions(id),
    person_category     TEXT    NOT NULL,
    elective_subject_id INTEGER REFERENCES subjects(id),
    updated_at          TEXT    NOT NULL,
    PRIMARY KEY (user_id, bank_version_id)
);
