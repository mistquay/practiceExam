-- 0015：AI 答疑（只增不删）。旧版本不读这些表，照常运行。
-- 开关与次数存 app_settings：ai_open_to_users、ai_allow_own、ai_per_user_daily、ai_site_daily，无行即默认值。

-- AI 来源：owner_user_id 为空是全站来源（至多一行），否则是该用户自己的来源（每人至多一行）。
-- 密钥只存 AES-GCM 密文和末 4 位提示；capabilities 记测试连接与退档结果（JSON）。
CREATE TABLE ai_sources (
    id            INTEGER PRIMARY KEY,
    owner_user_id INTEGER REFERENCES users(id),
    provider      TEXT    NOT NULL,
    base_url      TEXT    NOT NULL,
    model         TEXT    NOT NULL,
    thinking      TEXT    NOT NULL DEFAULT 'auto' CHECK (thinking IN ('off', 'low', 'medium', 'high', 'auto')),
    key_cipher    TEXT,
    key_hint      TEXT,
    capabilities  TEXT    NOT NULL DEFAULT '{}' CHECK (json_valid(capabilities)),
    prefer_own    INTEGER NOT NULL DEFAULT 1 CHECK (prefer_own IN (0, 1)),
    updated_at    TEXT    NOT NULL
);
CREATE UNIQUE INDEX ux_ai_sources_owner ON ai_sources (owner_user_id) WHERE owner_user_id IS NOT NULL;
CREATE UNIQUE INDEX ux_ai_sources_site ON ai_sources ((owner_user_id IS NULL)) WHERE owner_user_id IS NULL;

-- 用量：按本地日期、用户、来源（site 全站 / own 自己的）累计；全站次数限制只看 site。
CREATE TABLE ai_usage (
    day           TEXT    NOT NULL,
    user_id       INTEGER NOT NULL REFERENCES users(id),
    source        TEXT    NOT NULL CHECK (source IN ('site', 'own')),
    requests      INTEGER NOT NULL DEFAULT 0,
    failures      INTEGER NOT NULL DEFAULT 0,
    input_tokens  INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, user_id, source)
);

-- 对话：按题一条（stable_id 非空时每人每题唯一），不带题的提问各自成对话。只有本人能看、能删。
CREATE TABLE ai_conversations (
    id         INTEGER PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id),
    stable_id  TEXT,
    title      TEXT    NOT NULL,
    created_at TEXT    NOT NULL,
    updated_at TEXT    NOT NULL
);
CREATE UNIQUE INDEX ux_ai_conversations_question ON ai_conversations (user_id, stable_id) WHERE stable_id IS NOT NULL;
CREATE INDEX ix_ai_conversations_user ON ai_conversations (user_id, updated_at);

-- 消息：只存正文，不存思考内容。status：done 完成 / partial 中途停止或断线 / error 失败。
-- grounding 为条款号核对结果（JSON）；meta 为提问时的页面信息（如当时的作答，JSON）。
CREATE TABLE ai_messages (
    id              INTEGER PRIMARY KEY,
    conversation_id INTEGER NOT NULL REFERENCES ai_conversations(id),
    role            TEXT    NOT NULL CHECK (role IN ('user', 'assistant')),
    content         TEXT    NOT NULL,
    status          TEXT    NOT NULL DEFAULT 'done' CHECK (status IN ('done', 'partial', 'error')),
    grounding       TEXT    CHECK (grounding IS NULL OR json_valid(grounding)),
    meta            TEXT    CHECK (meta IS NULL OR json_valid(meta)),
    source          TEXT,
    model           TEXT,
    thinking_used   TEXT,
    input_tokens    INTEGER,
    output_tokens   INTEGER,
    created_at      TEXT    NOT NULL
);
CREATE INDEX ix_ai_messages_conversation ON ai_messages (conversation_id, id);
