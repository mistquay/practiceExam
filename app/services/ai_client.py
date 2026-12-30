"""调用 AI 厂商：OpenAI 兼容（Chat Completions）与 Claude 原生（Messages）两种协议，全部流式。

- 思考参数按 ai_providers.candidates 逐个试，400/422 就退下一个，最后不带参数；仍被拒再去掉工具。
- 用户自填的地址只允许公网 https：解析出的全部 IP 必须是公网，连接钉死在已检查的 IP 上
  （保留 Host 与 SNI，证书仍按域名校验），不跟随重定向。管理员的全站地址可填内网和 http。
- 报错只给分类后的白话，不回显上游原文和密钥。
"""
from __future__ import annotations

import asyncio
import ipaddress
import json
import socket
from collections.abc import AsyncIterator
from typing import Any
from urllib.parse import urlsplit, urlunsplit

import httpx

from app.services.ai_providers import candidates, max_tokens, protocol

ANTHROPIC_VERSION = "2026-10-21"  # 该版本不收采样参数（temperature 等），这里本来就不发
TIMEOUT = httpx.Timeout(connect=10.0, read=90.0, write=30.0, pool=10.0)  # read 即「多久没收到数据」
TOTAL_SECONDS = 300
_transport: httpx.AsyncBaseTransport | None = None  # 测试时替换成假上游


class AiError(Exception):
    """kind 供程序判断；str(exc) 是给用户看的话。"""

    def __init__(self, kind: str, message: str, status: int | None = None):
        super().__init__(message)
        self.kind = kind
        self.status = status


MESSAGES = {
    "blocked": "这个地址不能用：只能填公网的 https 地址",
    "network": "连不上 AI 服务，请检查地址是否正确，或稍后再试",
    "timeout": "AI 服务太久没有回应，请稍后再试",
    "auth": "密钥不对或没有权限，请检查密钥",
    "balance": "AI 账户余额不足或额度已用完",
    "not_found": "地址或模型名不对，AI 服务说找不到",
    "rate": "AI 服务太忙或限流了，请稍后再试",
    "server": "AI 服务暂时出错了，请稍后再试",
    "rejected": "AI 服务拒绝了这次请求，可能是模型名不对或不支持某些参数",
    "bad_response": "AI 服务返回的内容看不懂，请确认地址是兼容接口",
}


def _error(kind: str, status: int | None = None) -> AiError:
    return AiError(kind, MESSAGES[kind], status)


def _status_kind(status: int, text: str = "") -> str:
    if status in (401, 403):
        return "auth"
    if status == 402 or "insufficient" in text.lower() or "余额" in text or "quota" in text.lower():
        return "balance"
    if status == 404:
        return "not_found"
    if status == 429:
        return "rate"
    if status >= 500:
        return "server"
    return "rejected"


# ───────────────────────── 出网检查 ─────────────────────────

async def _resolve(host: str, port: int) -> list[str]:
    try:
        infos = await asyncio.get_running_loop().getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except OSError:
        raise _error("network") from None
    return sorted({info[4][0] for info in infos})


async def _target(url: str, allow_private: bool) -> tuple[str, dict[str, str], dict[str, Any]]:
    """返回 (实际请求地址, 额外请求头, httpx 扩展)。"""
    if allow_private:
        return url, {}, {}
    parts = urlsplit(url)
    host = (parts.hostname or "").lower()
    if parts.scheme != "https" or not host or parts.username or parts.password:
        raise _error("blocked")
    if host == "localhost" or host.endswith(".local") or host.endswith(".localhost") or "." not in host.strip("[]"):
        raise _error("blocked")
    port = parts.port or 443
    try:
        ips = [str(ipaddress.ip_address(host.strip("[]")))]  # 直接写 IP 的不走解析
    except ValueError:
        ips = await _resolve(host, port)
    if not ips or not all(ipaddress.ip_address(ip.split("%")[0]).is_global for ip in ips):
        raise _error("blocked")
    ip = next((x for x in ips if ":" not in x), ips[0])  # 优先 IPv4：服务器的容器网络没有 IPv6
    netloc = f"[{ip}]" if ":" in ip else ip
    if parts.port:
        netloc += f":{parts.port}"
    pinned = urlunsplit((parts.scheme, netloc, parts.path, parts.query, ""))
    host_header = host if not parts.port else f"{host}:{parts.port}"
    return pinned, {"Host": host_header}, {"sni_hostname": host}


async def check_public_url(url: str) -> None:
    """用户自填地址保存前先查一次：只允许公网 https。"""
    await _target(url, False)


def _client() -> httpx.AsyncClient:
    return httpx.AsyncClient(timeout=TIMEOUT, follow_redirects=False, trust_env=False, transport=_transport)


def _headers(src: dict[str, Any], key: str | None) -> dict[str, str]:
    if protocol(src["provider"]) == "anthropic":
        h = {"anthropic-version": ANTHROPIC_VERSION, "content-type": "application/json"}
        if key:
            h["x-api-key"] = key
        return h
    h = {"content-type": "application/json"}
    if key:
        h["authorization"] = f"Bearer {key}"
    return h


def _endpoint(src: dict[str, Any], path: str) -> str:
    return src["base_url"].rstrip("/") + path


# ───────────────────────── 模型列表 ─────────────────────────

async def list_models(src: dict[str, Any], key: str | None, *, allow_private: bool) -> list[str]:
    path = "/models?limit=1000" if protocol(src["provider"]) == "anthropic" else "/models"  # Claude 默认一页 20 个
    url, extra, ext = await _target(_endpoint(src, path), allow_private)
    try:
        async with _client() as client:
            resp = await client.get(url, headers={**_headers(src, key), **extra}, extensions=ext)
    except httpx.TimeoutException:
        raise _error("timeout") from None
    except httpx.HTTPError:
        raise _error("network") from None
    if resp.status_code >= 400:
        raise _error(_status_kind(resp.status_code, resp.text[:500]), resp.status_code)
    try:
        data = resp.json().get("data", [])
        ids = {str(m["id"]) for m in data if isinstance(m, dict) and m.get("id")}
    except (ValueError, AttributeError, TypeError):
        raise _error("bad_response") from None
    return sorted(i for i in ids if not key or key not in i)


# ───────────────────────── 请求体 ─────────────────────────

def _openai_body(src, system, messages, tools, params, level) -> dict[str, Any]:
    body: dict[str, Any] = {"model": src["model"], "messages": [{"role": "system", "content": system}, *messages],
                            "stream": True, "stream_options": {"include_usage": True}}
    limit_key = "max_completion_tokens" if src["provider"] == "openai" else "max_tokens"
    body[limit_key] = max_tokens(level)
    if tools:
        body["tools"] = [{"type": "function", "function": t} for t in tools]
    body.update(params)
    return body


def _anthropic_body(src, system, messages, tools, params, level) -> dict[str, Any]:
    body: dict[str, Any] = {"model": src["model"], "system": system, "messages": messages, "stream": True,
                            "max_tokens": max_tokens(level)}
    if tools:
        body["tools"] = [{"name": t["name"], "description": t["description"], "input_schema": t["parameters"]}
                         for t in tools]
    body.update(params)
    return body


# ───────────────────────── 流式解析 ─────────────────────────

class _ThinkFilter:
    """把正文里的 <think>…</think> 挪到思考内容，处理标签被切成两块的情况。"""

    OPEN, CLOSE = "<think>", "</think>"

    def __init__(self):
        self.inside = False
        self.buf = ""

    def feed(self, text: str) -> list[tuple[str, str]]:
        self.buf += text
        out: list[tuple[str, str]] = []
        while self.buf:
            tag = self.CLOSE if self.inside else self.OPEN
            at = self.buf.find(tag)
            if at >= 0:
                if at:
                    out.append(("reasoning" if self.inside else "text", self.buf[:at]))
                self.buf = self.buf[at + len(tag):]
                self.inside = not self.inside
                continue
            keep = next((n for n in range(len(tag) - 1, 0, -1) if self.buf.endswith(tag[:n])), 0)
            emit, self.buf = (self.buf[:-keep], self.buf[-keep:]) if keep else (self.buf, "")
            if emit:
                out.append(("reasoning" if self.inside else "text", emit))
            break
        return out


async def _sse(resp: httpx.Response) -> AsyncIterator[dict[str, Any]]:
    async for line in resp.aiter_lines():
        if not line.startswith("data:"):
            continue
        data = line[5:].strip()
        if not data or data == "[DONE]":
            continue
        try:
            yield json.loads(data)
        except ValueError:
            raise _error("bad_response") from None


async def _read_openai(resp: httpx.Response, state: dict[str, Any]) -> AsyncIterator[tuple[str, Any]]:
    think = _ThinkFilter()
    calls: dict[int, dict[str, Any]] = {}
    async for chunk in _sse(resp):
        if chunk.get("error"):
            raise _error("server")
        usage = chunk.get("usage")
        if usage:
            state["usage"] = (int(usage.get("prompt_tokens") or 0), int(usage.get("completion_tokens") or 0))
        for choice in chunk.get("choices") or []:
            delta = choice.get("delta") or {}
            reasoning = delta.get("reasoning_content") or delta.get("reasoning")
            if isinstance(reasoning, str) and reasoning:
                state["reasoning"] += reasoning
                yield "reasoning", reasoning
            if delta.get("content"):
                for kind, piece in think.feed(delta["content"]):
                    if kind == "text":
                        state["text"] += piece
                    yield kind, piece
            for tc in delta.get("tool_calls") or []:
                slot = calls.setdefault(int(tc.get("index", 0)), {"id": "", "name": "", "arguments": ""})
                fn = tc.get("function") or {}
                slot["id"] = tc.get("id") or slot["id"]
                slot["name"] += fn.get("name") or ""
                slot["arguments"] += fn.get("arguments") or ""
                if tc.get("extra_content"):  # Gemini 3 的 thought_signature 在这里，同一轮回传时要原样带回
                    slot["extra_content"] = tc["extra_content"]
            if choice.get("finish_reason"):
                state["finish"] = choice["finish_reason"]
    state["tool_calls"] = [c for _, c in sorted(calls.items()) if c["name"]]


async def _read_anthropic(resp: httpx.Response, state: dict[str, Any]) -> AsyncIterator[tuple[str, Any]]:
    blocks: dict[int, dict[str, Any]] = {}
    async for ev in _sse(resp):
        kind = ev.get("type")
        if kind == "error":
            raise _error("server")
        if kind == "message_start":
            u = (ev.get("message") or {}).get("usage") or {}
            state["usage"] = (int(u.get("input_tokens") or 0), int(u.get("output_tokens") or 0))
        elif kind == "content_block_start":
            block = dict(ev.get("content_block") or {})
            if block.get("type") == "tool_use":
                block["partial"] = ""
            blocks[int(ev.get("index", 0))] = block
        elif kind == "content_block_delta":
            block = blocks.setdefault(int(ev.get("index", 0)), {"type": "text", "text": ""})
            d = ev.get("delta") or {}
            if d.get("type") == "text_delta":
                block["text"] = block.get("text", "") + d.get("text", "")
                state["text"] += d.get("text", "")
                yield "text", d.get("text", "")
            elif d.get("type") == "thinking_delta":
                block["thinking"] = block.get("thinking", "") + d.get("thinking", "")
                yield "reasoning", d.get("thinking", "")
            elif d.get("type") == "signature_delta":
                block["signature"] = block.get("signature", "") + d.get("signature", "")
            elif d.get("type") == "input_json_delta":
                block["partial"] = block.get("partial", "") + d.get("partial_json", "")
        elif kind == "message_delta":
            u = ev.get("usage") or {}
            if u.get("output_tokens") is not None:  # message_delta 里是累计值
                state["usage"] = (max(state["usage"][0], int(u.get("input_tokens") or 0)), int(u["output_tokens"]))
            if (ev.get("delta") or {}).get("stop_reason"):
                state["finish"] = ev["delta"]["stop_reason"]
    content = []
    for _, block in sorted(blocks.items()):
        if block.get("type") == "tool_use":
            partial = block.pop("partial", "")
            try:
                block["input"] = json.loads(partial) if partial else {}
            except ValueError:
                block["input"] = {}
            state["tool_calls"].append({"id": block.get("id", ""), "name": block.get("name", ""),
                                        "arguments": json.dumps(block["input"], ensure_ascii=False)})
        if block.get("type") == "text" and not block.get("text"):
            continue  # 空文本块回传会被拒
        content.append(block)
    state["blocks"] = content


# ───────────────────────── 一次对话轮 ─────────────────────────

async def stream_round(src: dict[str, Any], key: str | None, *, system: str, messages: list[dict],
                       tools: list[dict] | None, allow_private: bool, state: dict[str, Any]) -> AsyncIterator[tuple[str, Any]]:
    """发一轮请求并流式产出 ("text"|"reasoning", 文本)。结束后 state 里有：
    text、reasoning、tool_calls、usage、finish、used（实际思考档）、tools_ok、ladder（成功的候选序号）、assistant（回传用）。"""
    anthropic = protocol(src["provider"]) == "anthropic"
    level = src["thinking"]
    caps = src.get("capabilities") or {}
    options = candidates(src["provider"], level)
    start = min(int(caps.get("thinking", {}).get(level, {}).get("index", 0)), len(options) - 1)
    ladder = [(i, label, params, bool(tools)) for i, (label, params) in enumerate(options) if i >= start]
    if tools and caps.get("tools") is not False:
        ladder.append((len(options) - 1, "auto", {}, False))
    else:
        ladder = [(i, label, params, False) for i, label, params, _ in ladder]
    url, extra, ext = await _target(_endpoint(src, "/messages" if anthropic else "/chat/completions"), allow_private)
    headers = {**_headers(src, key), **extra, "accept": "text/event-stream"}
    last: AiError | None = None
    async with _client() as client:
        for index, label, params, use_tools in ladder:
            build = _anthropic_body if anthropic else _openai_body
            body = build(src, system, messages, tools if use_tools else None, params, label if label != "auto" else level)
            for attempt in range(2):
                try:
                    req = client.build_request("POST", url, headers=headers, json=body, extensions=ext)
                    resp = await client.send(req, stream=True)
                except httpx.TimeoutException:
                    raise _error("timeout") from None
                except httpx.HTTPError:
                    raise _error("network") from None
                if resp.status_code in (429, 500, 502, 503, 504) and attempt == 0:
                    wait = resp.headers.get("retry-after", "1")
                    await resp.aclose()
                    await asyncio.sleep(min(float(wait) if wait.replace(".", "", 1).isdigit() else 1.0, 3.0))
                    continue
                break
            if resp.status_code in (400, 422):
                text = (await resp.aread()).decode("utf-8", "replace")[:500]
                await resp.aclose()
                last = _error(_status_kind(resp.status_code, text), resp.status_code)
                if last.kind == "balance":
                    raise last
                continue
            if resp.status_code >= 400:
                text = (await resp.aread()).decode("utf-8", "replace")[:500]
                await resp.aclose()
                raise _error(_status_kind(resp.status_code, text), resp.status_code)
            state.update(text="", reasoning="", tool_calls=[], usage=(0, 0), finish=None, blocks=[],
                         used=label, tools_ok=use_tools, ladder=index)
            try:
                reader = _read_anthropic(resp, state) if anthropic else _read_openai(resp, state)
                async with asyncio.timeout(TOTAL_SECONDS):
                    async for event in reader:
                        yield event
            except httpx.TimeoutException:
                raise _error("timeout") from None
            except TimeoutError:
                raise _error("timeout") from None
            except httpx.HTTPError:
                raise _error("network") from None
            finally:
                await resp.aclose()
            state["assistant"] = _assistant_message(anthropic, state)
            return
    raise last or _error("rejected")


def _assistant_message(anthropic: bool, state: dict[str, Any]) -> dict[str, Any]:
    """工具往返时回传给上游的 assistant 消息（同一轮内需要原样带回思考内容的厂商照带）。"""
    if anthropic:
        return {"role": "assistant", "content": state["blocks"]}
    msg: dict[str, Any] = {"role": "assistant", "content": state["text"] or None}
    if state["tool_calls"]:
        msg["tool_calls"] = [{"id": c["id"] or f"call_{i}", "type": "function",
                              "function": {"name": c["name"], "arguments": c["arguments"] or "{}"},
                              **({"extra_content": c["extra_content"]} if c.get("extra_content") else {})}
                             for i, c in enumerate(state["tool_calls"])]
    if state["reasoning"]:
        msg["reasoning_content"] = state["reasoning"]
    return msg


def tool_results(anthropic: bool, state: dict[str, Any], results: list[str]) -> list[dict[str, Any]]:
    if anthropic:
        return [{"role": "user", "content": [
            {"type": "tool_result", "tool_use_id": c["id"], "content": r} for c, r in zip(state["tool_calls"], results)]}]
    calls = state["assistant"].get("tool_calls", [])
    return [{"role": "tool", "tool_call_id": c["id"], "content": r} for c, r in zip(calls, results)]


# ───────────────────────── 测试连接 ─────────────────────────

PING_TOOL = {"name": "ping", "description": "连通性测试：被要求时调用一次。",
             "parameters": {"type": "object", "properties": {}, "additionalProperties": False}}


async def test_source(src: dict[str, Any], key: str | None, *, allow_private: bool) -> dict[str, Any]:
    steps: list[dict[str, Any]] = []
    caps: dict[str, Any] = {}

    def step(name: str, ok: bool, message: str) -> None:
        steps.append({"name": name, "ok": ok, "message": message})

    try:
        models = await list_models(src, key, allow_private=allow_private)
        step("连通与鉴权", True, f"已连上，模型列表里有 {len(models)} 个模型"
             + ("" if not models or src["model"] in models else "，但没有找到你填的模型名"))
    except AiError as exc:
        if exc.kind != "not_found":
            step("连通与鉴权", False, str(exc))
            return {"steps": steps, "caps": None}
        step("连通与鉴权", True, "这个服务不提供模型列表，继续测试")

    state: dict[str, Any] = {}
    try:
        text = ""
        async for kind, piece in stream_round(src, key, system="你是连通性测试助手。", allow_private=allow_private,
                                              messages=[{"role": "user", "content": "只回复 OK"}], tools=None, state=state):
            if kind == "text":
                text += piece
        if not text.strip():
            step("模型回答（流式）", False, "连上了，但模型没有返回正文")
            return {"steps": steps, "caps": None}
        used = state["used"]
        caps["thinking"] = {src["thinking"]: {"index": state["ladder"], "used": used}}
        from app.services.ai_providers import LEVEL_LABELS
        note = "" if used == src["thinking"] else f"；要的是「{LEVEL_LABELS[src['thinking']]}」，实际用「{LEVEL_LABELS[used]}」"
        step("模型回答（流式）", True, f"模型能正常流式回答，思考档位「{LEVEL_LABELS[used]}」{note}")
    except AiError as exc:
        step("模型回答（流式）", False, str(exc))
        return {"steps": steps, "caps": None}

    probe = {**src, "capabilities": {"thinking": caps["thinking"]}}
    state = {}
    try:
        async for _ in stream_round(probe, key, system="你是连通性测试助手。", allow_private=allow_private,
                                    messages=[{"role": "user", "content": "请调用一次 ping 工具，不要回答文字。"}],
                                    tools=[PING_TOOL], state=state):
            pass
        caps["tools"] = bool(state.get("tools_ok") and state.get("tool_calls"))
        step("工具调用", caps["tools"], "支持工具调用，AI 可以自己查题库和你的错题" if caps["tools"]
             else "这个模型没有调用工具；问 AI 时只用随题带上的资料，功能照常")
    except AiError:
        caps["tools"] = False
        step("工具调用", False, "这个模型不支持工具调用；问 AI 时只用随题带上的资料，功能照常")
    return {"steps": steps, "caps": caps}
