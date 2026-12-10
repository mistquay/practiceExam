-- 学习方向改存专业代码（specialties.code），不再依赖题库版本内的科目 id。只增不删：
-- 原 elective_subject_id 列与数据保留；specialty_code 由其所指科目的源文件专业代码回填。
ALTER TABLE user_study_profiles ADD COLUMN specialty_code TEXT;

UPDATE user_study_profiles SET specialty_code = (
    SELECT sf.specialty_code FROM subject_sources ss
    JOIN source_files sf ON sf.id = ss.source_file_id
    WHERE ss.subject_id = user_study_profiles.elective_subject_id AND sf.specialty_code IS NOT NULL
    LIMIT 1
) WHERE elective_subject_id IS NOT NULL;
