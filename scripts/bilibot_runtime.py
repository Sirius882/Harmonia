"""Runtime contracts used by the native Harmonia BiliBot core."""
import asyncio
from contextvars import ContextVar
from dataclasses import field
import json
import os
from types import SimpleNamespace
from typing import Generic, TypeVar

import aiohttp
from pydantic.dataclasses import dataclass

from bilibot_paths import APP, CACHE, SETTINGS, STATE, UPSTREAM

REQUEST = ContextVar("request")
T = TypeVar("T")

@dataclass
class FunctionTool(Generic[T]):
    name: str = ""
    description: str = ""
    parameters: dict = field(default_factory=dict)
    handler: object = None

    async def call(self, context, **args):
        if self.handler is None:
            raise NotImplementedError
        return await self.handler(context, **args)


class Request:
    @property
    def query(self):
        return REQUEST.get().get("query", {})

    async def json(self, default=None):
        return REQUEST.get().get("body", default)


request = Request()
ToolSet = lambda tools: SimpleNamespace(tools=tools)
ToolExecResult = str
ActivityContext = SimpleNamespace
TextPart = SimpleNamespace
Plain = Image = Node = Nodes = Reply = SimpleNamespace
MessageChain = list


def json_response(body):
    return 200, body


def error_response(message, status_code=400):
    return status_code, {"status": "error", "message": str(message)}


class BiliEvent:
    role = "member"

    def __init__(self, channel, uid, text, **kwargs):
        self.channel = channel
        self.uid = str(uid)
        self.message_str = text
        self.unified_msg_origin = f"bilibili:FriendMessage:{channel}:{uid}"
        self.is_private_chat = lambda: channel == "private"

    def get_sender_id(self):
        return self.uid

    def get_platform_name(self):
        return "bilibili"

    def is_admin(self):
        return False


def native_setting(key):
    return not (key.startswith(("ASTRBOT_", "QQ_", "WEB_SEARCH_", "EMBEDDING_", "IMAGE_VISION_", "VIDEO_VISION_"))
                or key.endswith(("_PROVIDER_ID", "_API_KEY", "_API_BASE", "_MODEL"))
                or key in {"USE_ASTRBOT_PERSONA", "CUSTOM_SYSTEM_PROMPT", "SLEEP_START", "SLEEP_END",
                           "ENABLE_MOOD", "ENABLE_AFFECTION", "ENABLE_PERSONALITY_EVOLUTION", "ENABLE_AUTONOMOUS_DAILY_PLAN",
                           "ENABLE_MEMO", "ENABLE_SELF_MEMORY", "ENABLE_MEME_LEARNING", "ENABLE_BILI_SHARE_PARSE", "ENABLE_CROSS_PLATFORM_ACTIVITY_STATUS", "ENABLE_LLM_TOOLS", "ENABLE_OWNER_RECOMMEND", "ENABLE_TELL_OWNER", "ENABLE_DAILY_SUMMARY", "ENABLE_WEEKLY_SUMMARY", "MEMORY_ISOLATION_MODE", "ENABLE_SAFE_CROSS_PLATFORM_MEMORY"})


class ToolContext(Generic[T]):
    def __init__(self, context):
        self.context = context


class Settings(dict):
    def save_config(self):
        CACHE.mkdir(parents=True, exist_ok=True)
        tmp = CACHE / f"settings-{os.getpid()}.tmp"
        tmp.write_text(json.dumps(self, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp, SETTINGS)


class HostContext:
    def __init__(self, http):
        self.http = http
        self.routes = {}
        self.tools = []
        self.persona_manager = self

    def register_web_api(self, url, handler, methods, _description):
        for method in methods:
            self.routes[method, url.split("/", 2)[-1]] = handler

    def add_llm_tools(self, *tools):
        self.tools.extend(tools)

    def get_llm_tool_manager(self):
        return SimpleNamespace(func_list=self.tools, iter_builtin_tools=lambda: [])

    def get_all_stars(self):
        return []

    async def call_host(self, destination, payload):
        if destination == "dsh":
            url = os.environ["HARMONIA_BILIBOT_LLM"]
        else:
            settings = {"bridge": ("HARMONIA_BILIBOT_BRIDGE", "/harmonia/bilibot-memory")}
            base, route = settings[destination]
            url = os.environ[base] + route
        timeout = aiohttp.ClientTimeout(total=605) if payload.get("operation") == "inspect" else None
        async with self.http.post(url, json=payload,
                                  headers={"Authorization": "Bearer " + os.environ["HARMONIA_BILIBOT_TOKEN"]},
                                  **({"timeout": timeout} if timeout else {})) as response:
            response.raise_for_status()
            return await response.json()

    async def read_persona(self):
        return await asyncio.to_thread((APP / "config" / "PERSONA.md").read_text, encoding="utf-8")

    async def request_model(self, messages, system, limit, *, vision=False, tools=()):
        query = {"messages": messages, "system": system or "", "maxTokens": limit, "vision": vision, "tools": tools}
        return await self.call_host("dsh", query)

    @staticmethod
    def prompt_parts(prompt):
        if isinstance(prompt, str):
            return [{"type": "text", "text": prompt}]
        content = []
        for part in prompt:
            if part.get("type") == "text":
                content.append({"type": "text", "text": part["text"]})
            elif part.get("type") == "image_url":
                prefix, _, value = part["image_url"]["url"].partition(",")
                if prefix not in ("data:image/jpeg;base64", "data:image/png;base64", "data:image/webp;base64"):
                    raise ValueError("A supported inline image is required")
                if not value or len(value) > 4_000_000:
                    raise ValueError("Invalid inline image size")
                content.append({"type": "image", "mediaType": prefix[5:-7], "data": value})
        return content

    async def generate(self, prompt, system_prompt="", max_tokens=400, *, vision=False):
        messages = [{"role": "user", "content": self.prompt_parts(prompt)}]
        result = await self.request_model(messages, system_prompt, max_tokens, vision=vision)
        return result.get("text", "")

    async def run_tools(self, event, prompt, system_prompt, tools, max_steps, tool_call_timeout, max_tokens):
        available = {tool.name: tool for tool in tools}
        definitions = [{"name": tool.name, "description": tool.description, "parameters": tool.parameters} for tool in available.values()]
        steps = min(max(1, int(max_steps)), 12)
        if os.environ.get("HARMONIA_BILIBOT_LLM") and definitions:
            import secrets
            from aiohttp import web
            token = secrets.token_hex(24)

            async def handle_tool(req):
                if req.headers.get("Authorization") != f"Bearer {token}":
                    return web.json_response({"error": "forbidden"}, status=403)
                try:
                    data = await req.json()
                    tool = available.get(data.get("name"))
                    if not tool:
                        return web.json_response({"isError": True, "text": "Tool not authorized for this event"})
                    args = data.get("arguments") or {}
                    if not isinstance(args, dict):
                        return web.json_response({"isError": True, "text": "Invalid tool arguments"})

                    async def invoke():
                        if tool.handler:
                            return await tool.handler(event, **args)
                        return await tool.call(ToolContext(SimpleNamespace(event=event)), **args)

                    output = str(await asyncio.wait_for(invoke(), timeout=min(30, tool_call_timeout)))[:12000]
                    return web.json_response({"isError": False, "text": output})
                except Exception:
                    return web.json_response({"isError": True, "text": "本次工具调用失败或未获授权。"})

            app = web.Application()
            app.router.add_post("/tool", handle_tool)
            runner = web.AppRunner(app)
            await runner.setup()
            try:
                site = web.TCPSite(runner, "127.0.0.1", 0)
                await site.start()
                port = site._server.sockets[0].getsockname()[1]
                payload = {
                    "operation": "agent_run",
                    "callbackUrl": f"http://127.0.0.1:{port}/tool",
                    "callbackToken": token,
                    "system": system_prompt or "",
                    "content": self.prompt_parts(prompt),
                    "tools": definitions,
                    "maxSteps": steps,
                    "maxTokens": max_tokens,
                }
                async with self.http.post(
                    os.environ["HARMONIA_BILIBOT_LLM"],
                    json=payload,
                    headers={"Authorization": "Bearer " + os.environ["HARMONIA_BILIBOT_TOKEN"]},
                    timeout=aiohttp.ClientTimeout(total=180),
                ) as response:
                    response.raise_for_status()
                    result = await response.json()
                    return result.get("text", "")
            finally:
                await runner.cleanup()
        messages = [{"role": "user", "content": self.prompt_parts(prompt)}]
        for step in range(steps + 1):
            result = await self.request_model(messages, system_prompt, max_tokens, tools=definitions if step < steps else [])
            calls = result.get("calls", [])
            text = result.get("text", "")
            if not calls or step >= steps:
                return text
            messages.append({"role": "assistant", "source": result["source"],
                             "content": result.get("reasoning", []) + ([{"type": "text", "text": text}] if text else []) + calls})
            for call in calls:
                tool = available.get(call["name"])
                error = False
                try:
                    if not tool:
                        raise ValueError("Tool not authorized for this event")
                    async def invoke():
                        args = json.loads(call["arguments"])
                        if tool.handler:
                            return await tool.handler(event, **args)
                        return await tool.call(ToolContext(SimpleNamespace(event=event)), **args)
                    output = str(await asyncio.wait_for(invoke(), timeout=min(30, tool_call_timeout)))[:12000]
                except Exception:
                    output, error = "本次工具调用失败或未获授权。", True
                messages.append({"role": "tool", "toolCallId": call["id"], "isError": error,
                                 "content": [{"type": "text", "text": output}]})
        return ""


