"""AI 厂商预设与五档思考级别映射。

只按厂商（预设）决定参数写法，不写死模型名；模型不支持时由调用方按候选顺序逐个退，
全部被拒再不带思考参数（「自动」）。依据见 plan.md 第 7 节及各家官方文档（2026-12-30）。
"""
from __future__ import annotations

LEVELS = ("off", "low", "medium", "high", "auto")
LEVEL_LABELS = {"off": "关", "low": "低", "medium": "中", "high": "高", "auto": "自动"}

# protocol：openai = Chat Completions 兼容；anthropic = Claude Messages 原生协议
PRESETS: list[dict] = [
    {"id": "openai", "name": "OpenAI", "protocol": "openai", "base_url": "https://api.openai.com/v1"},
    {"id": "anthropic", "name": "Claude（Anthropic）", "protocol": "anthropic", "base_url": "https://api.anthropic.com/v1"},
    {"id": "gemini", "name": "Gemini", "protocol": "openai",
     "base_url": "https://generativelanguage.googleapis.com/v1beta/openai"},
    {"id": "deepseek", "name": "DeepSeek", "protocol": "openai", "base_url": "https://api.deepseek.com"},
    {"id": "qwen", "name": "通义千问（百炼）", "protocol": "openai",
     "base_url": "https://dashscope.aliyuncs.com/compatible-mode/v1"},
    {"id": "kimi", "name": "Kimi（月之暗面）", "protocol": "openai", "base_url": "https://api.moonshot.cn/v1"},
    {"id": "zhipu", "name": "智谱 GLM", "protocol": "openai", "base_url": "https://open.bigmodel.cn/api/paas/v4"},
    {"id": "doubao", "name": "豆包（火山方舟）", "protocol": "openai", "base_url": "https://ark.cn-beijing.volces.com/api/v3"},
    {"id": "openrouter", "name": "OpenRouter", "protocol": "openai", "base_url": "https://openrouter.ai/api/v1"},
    {"id": "custom", "name": "自定义兼容地址（本地模型、中转）", "short": "自定义地址", "protocol": "openai", "base_url": ""},
]
PRESET_IDS = {p["id"] for p in PRESETS}

# 开思考时给输出上限加的预算（token）；正文本身另给 1500。
THINKING_BUDGET = {"off": 0, "low": 1024, "medium": 4096, "high": 8192, "auto": 4096}
ANSWER_TOKENS = 1500


def protocol(provider: str) -> str:
    return "anthropic" if provider == "anthropic" else "openai"


# 要求历史回答带回思考内容（reasoning_content）的厂商：DeepSeek 带工具时缺了返回 400（官方文档写明）；
# Kimi K3 始终保留历史思考、智谱 GLM-5.4 起默认保留，文档要求原样带回（未写缺了是否报错）；豆包未查到，按同样处理。
FOLD_HISTORY = {"deepseek", "kimi", "zhipu", "doubao"}


def fold_history(provider: str) -> bool:
    return provider in FOLD_HISTORY


def _effort(key: str, level: str) -> dict:
    return {key: level}


def candidates(provider: str, level: str) -> list[tuple[str, dict]]:
    """某档位依次尝试的 (实际档位, 请求参数)。末尾总有一个不带参数的「自动」兜底。"""
    if level == "auto":
        return [("auto", {})]
    out: list[tuple[str, dict]]
    if provider == "anthropic":
        # 新一代多数模型 disabled 会被拒（400），退到最低档；display 要写 summarized 才看得到思考摘要
        on = lambda lv: {"thinking": {"type": "adaptive", "display": "summarized"}, "output_config": {"effort": lv}}  # noqa: E731
        out = [("off", {"thinking": {"type": "disabled"}}), ("low", on("low"))] if level == "off" else [(level, on(level))]
    elif provider == "deepseek":
        # 官方只有 low/high/max 三档：中 → high，高 → max
        effort = {"low": "low", "medium": "high", "high": "max"}
        out = ([("off", {"thinking": {"type": "disabled"}})] if level == "off"
               else [(level, {"thinking": {"type": "enabled"}, "reasoning_effort": effort[level]})])
    elif provider == "qwen":
        out = ([("off", {"enable_thinking": False})] if level == "off"
               else [(level, {"enable_thinking": True, "thinking_budget": THINKING_BUDGET[level]})])
    elif provider == "kimi":
        # 始终思考，关不掉；默认 max 较贵，「高」只用 high
        out = {"off": [("low", _effort("reasoning_effort", "low"))],
               "low": [("low", _effort("reasoning_effort", "low"))],
               "medium": [("medium", _effort("reasoning_effort", "medium")), ("high", _effort("reasoning_effort", "high"))],
               "high": [("high", _effort("reasoning_effort", "high"))]}[level]
    elif provider == "zhipu":
        out = [(level, {"thinking": {"type": "disabled" if level == "off" else "enabled"}})]
    elif provider == "doubao":
        out = ([("off", {"thinking": {"type": "disabled"}})] if level == "off"
               else [(level, {"thinking": {"type": "enabled"}, "reasoning_effort": level}),
                     (level, {"thinking": {"type": "enabled"}})])
    elif provider == "openrouter":
        out = [(level, {"reasoning": {"effort": "none" if level == "off" else level}})]
    elif provider == "gemini":
        # 2.5 系列 none 可关；3/4 系列关不掉，退到 minimal
        out = ([("off", _effort("reasoning_effort", "none")), ("low", _effort("reasoning_effort", "minimal")),
                ("low", _effort("reasoning_effort", "low"))]
               if level == "off" else [(level, _effort("reasoning_effort", level))])
    else:  # openai、custom（vLLM / Ollama / 中转）
        out = ([("off", _effort("reasoning_effort", "none")), ("low", _effort("reasoning_effort", "low"))]
               if level == "off" else [(level, _effort("reasoning_effort", level))])
    return out + [("auto", {})]


def max_tokens(level: str) -> int:
    return ANSWER_TOKENS + THINKING_BUDGET.get(level, 0)
