"""Generate the pinned BiliBot port from the original, licensed upstream checkout."""
from pathlib import Path
import argparse
import ast
import json
import re
import shutil

from bilibot_panel import adapt_panel, adapt_panel_styles

APP = Path(__file__).resolve().parents[1]
SOURCE = APP / 'vendor/bilibili-ai-bot'
PORT = APP / 'vendor/bilibili-ai-bot-native'

IMPORTS = {
    'from astrbot.api import logger': 'from bilibot_paths import logger',
    'from astrbot.api.star import Context': 'from bilibot_runtime import HostContext as Context',
    'from astrbot.api.web import ': 'from bilibot_runtime import ',
    'from astrbot.core.agent.run_context import ContextWrapper': 'from bilibot_runtime import ToolContext as ContextWrapper',
    'from astrbot.core.agent.tool import ': 'from bilibot_runtime import ',
    'from astrbot.core.astr_agent_context import AstrAgentContext': 'from bilibot_runtime import ActivityContext as AstrAgentContext',
    'from astrbot.api.event import MessageChain': 'from bilibot_runtime import MessageChain',
    'from astrbot.api.message_components import ': 'from bilibot_runtime import ',
    'import astrbot.api.message_components as Comp': 'import bilibot_runtime as Comp',
    'from astrbot.core.agent.message import TextPart': 'from bilibot_runtime import TextPart',
}


DSH_GATEWAY = '''    async def call(self, prompt, system_prompt="", max_tokens=300, provider_id=None, *, circuit=None, timeout=None):
        return await self._dsh_call(lambda _: self._context().generate(prompt, system_prompt, max_tokens), None, circuit, timeout)

    async def tool_loop(self, prompt, system_prompt="", *, event, tools, max_steps,
                        tool_call_timeout=120, provider_id=None, circuit=None, timeout=None, max_tokens=900):
        if not tools:
            return await self.call(prompt, system_prompt, max_tokens, circuit=circuit, timeout=timeout)
        return await self._dsh_call(lambda _: self._context().run_tools(
            event, prompt, system_prompt, tools, max_steps, tool_call_timeout, max_tokens), None, circuit, timeout)

'''

DSH_PURPOSES = '''    def purpose_route(self, purpose):
        return ("provider", "dsh-default")

    async def purpose_tool_loop(self, purpose, prompt, system_prompt="", **kwargs):
        return await self.tool_loop(prompt, system_prompt, circuit=self.purpose_circuit(purpose), **kwargs)

    async def purpose_call(self, purpose, prompt, system_prompt="", max_tokens=600):
        return await self.call(prompt, system_prompt, max_tokens, circuit=self.purpose_circuit(purpose))
'''

DSH_WEB_SEARCH = '''class WebSearch:
    def __init__(self, host, _cache):
        self.host = host

    async def _web_search(self, query):
        if not self.host.settings.get("ENABLE_WEB_SEARCH") or not str(query).strip():
            return ""
        try:
            result = await self.host.context.call_host("dsh", {"operation": "search", "query": str(query)[:300]})
            return result.get("text", "")
        except Exception:
            return ""
'''

def adapt(path, text):
    if path == 'core/infra/bili_event.py':
        return 'from bilibot_runtime import BiliEvent as make_bili_event\n'
    if path == 'core/config.py':
        text = text.replace('from astrbot.api.star import StarTools', 'from bilibot_paths import STATE, CACHE')
        text = text.replace('str(StarTools.get_data_dir(PLUGIN_NAME))', 'str(STATE)')
        text = re.sub(r'(?m)^(TEMP_(IMAGE|VIDEO)_DIR) = .*$', r'\1 = str(CACHE / "\2".lower())', text)
    for original, replacement in IMPORTS.items():
        text = text.replace(original, replacement)
    if path == 'core/web/config_page.py':
        text = text.replace('if key not in PROTECTED_CONFIG_KEYS', 'if key not in PROTECTED_CONFIG_KEYS and native_setting(key)')
        text = 'from bilibot_runtime import native_setting\n' + text if 'from __future__ import annotations' not in text else text.replace(
            'from __future__ import annotations', 'from __future__ import annotations\n\nfrom bilibot_runtime import native_setting')
    if path in ('core/features/reply_context.py', 'core/features/dynamic_post.py'):
        text = re.sub(r'(?m)^(\s*perm = )format_numbered\(self.states.permanent_memory.read\(\[\]\), [^\n]+$', r'\1""', text)
    if path == 'core/web/__init__.py':
        before = text.index('    app = app_of(plugin_instance)')
        after = text.index('    routes:', before)
        text = text[:before] + text[after:]
        text = '\n'.join(line for line in text.split('\n') if not line.strip().startswith('("extension'))
        text = text.replace('astrbot_plugin_bilibili_ai_bot', 'harmonia-bilibot')
    if path == 'core/infra/models.py':
        before = text.index('        base_prompt = ""')
        after = text.index('        addon =', before)
        text = text[:before] + '        base_prompt = (await self._host.context.read_persona()).strip()\n' + text[after:]
    if path == 'core/infra/llm.py':
        text = '"""DSH generation with BiliBot circuit breaking and purpose-specific diagnostics."""\n' + text[text.index('from __future__ import annotations'):]
        before = text.index('    def resolve_provider(')
        after = text.index('    async def _astrbot_call(', before)
        text = text[:before] + DSH_GATEWAY + text[after:text.index('    def purpose_route(', after)] + DSH_PURPOSES
        text = text.replace('pid = self.resolve_provider(provider_id)', 'pid = "dsh-default"')
        text = text.replace('from .text import normalize_openai_base_url\n', '')
        text = text.replace('text = resp.completion_text.strip() if resp and resp.completion_text else ""', 'text = str(resp or "").strip()')
        text = text.replace('route="astrbot_provider"', 'route="dsh"')
    if path.startswith('core/features/'):
        text = re.sub(r'\s+and self\.settings\.get\("WEB_SEARCH_API_KEY"\)', '', text)
        text = text.replace('        if not self.settings.get("WEB_SEARCH_API_KEY"):\n            return ""\n', '')
    if path == 'core/infra/search.py':
        return DSH_WEB_SEARCH
    if path == 'core/infra/vision.py':
        text = text.replace('            kwargs = {"chat_provider_id": provider_id, "prompt": content_parts, "max_tokens": max_tokens}\n'
                            '            if system_prompt:\n                kwargs["system_prompt"] = system_prompt\n', '')
        text = text.replace('resp = await self.context.llm_generate(**kwargs)',
                            'resp = await self.context.generate(content_parts, system_prompt, max_tokens, vision=True)')
        text = text.replace('if resp and resp.completion_text:', 'if resp:').replace('return resp.completion_text.strip()', 'return resp.strip()')
    if path == 'core/features/_watch_video.py':
        text = text.replace('memory_type="video", extra={"bvid": bvid,',
                            'source=watch_round.seen_source(video), memory_type="video", extra={"bvid": bvid, '
                            '"analysis_basis": analysis_info.get("analysis_basis"), "content_analyzed": '
                            'bool(analysis_info.get("analysis_basis")) and analysis_info.get("analysis_basis") not in {"metadata", "seen_only"},')
    if path == 'core/features/bangumi.py':
        text = text.replace('memory_type="bangumi",', 'memory_type="bangumi", source="bangumi",', 1)
    if path == 'core/runner.py':
        text = text.replace('            self.task = asyncio.create_task(\n                self.main_loop(), name=MAIN_TASK_NAME\n            )', '            # The Harmonia wake clock owns all background ticks.')
        text = text.replace('if self._running and self.task and not self.task.done():', 'if self._running:')
        before = text.index('        if not self.bili_http._has_cookie():')
        after = text.index('    async def start(', before)
        text = text[:before] + text[after:]

    if re.search(r'^\s*(?:from|import)\s+astrbot\b', text, re.M):
        raise RuntimeError(f'Unhandled dependency in {path}')
    return text.replace('AstrAgentContext', 'BiliActivityContext').replace('_astrbot_call', '_dsh_call').replace('_astrbot_multimodal_generate', '_dsh_multimodal_generate').replace('AstrBot', 'DSH')


def main():
    PORT.mkdir(exist_ok=True)
    for file in ('LICENSE', '_conf_schema.json', 'metadata.yaml'):
        shutil.copyfile(SOURCE / file, PORT / file)
    for item in (SOURCE / 'core').rglob('*'):
        if not item.is_file() or item.suffix not in ('.py', '.json', '.yaml', '.txt', '.sql'):
            continue
        relative = item.relative_to(SOURCE)
        output = PORT / relative
        output.parent.mkdir(parents=True, exist_ok=True)
        if item.suffix == '.py':
            output.write_text(adapt(relative.as_posix(), item.read_text(encoding='utf-8-sig')), encoding='utf-8')
        else:
            shutil.copyfile(item, output)
    port_panel()


def source_assignment(path, name, *, class_name=None):
    scope = ast.parse(path.read_text(encoding='utf-8-sig')).body
    if class_name:
        scope = next(node.body for node in scope if isinstance(node, ast.ClassDef) and node.name == class_name)
    return next(ast.literal_eval(node.value) for node in scope if isinstance(node, ast.Assign)
                and any(isinstance(target, ast.Name) and target.id == name for target in node.targets))


def port_video_pool_picker():
    zones = source_assignment(SOURCE / 'core/config.py', 'BILI_ZONES')
    aliases = source_assignment(SOURCE / 'core/infra/bili/video_pools.py', 'VIDEO_POOL_ALIASES', class_name='BiliVideoPools')
    catalog = [(rid, zone['name'], list(zone['children'].items())) for rid, zone in zones.items()]
    output = PORT / 'pages/bilibot/assets/video-pool-picker.js'
    output.parent.mkdir(parents=True, exist_ok=True)
    module = (APP / 'admin/bilibot-video-pools.js').read_text(encoding='utf-8')
    output.write_text(f'const poolZones = {json.dumps(catalog, ensure_ascii=False)};\n'
                      f'const poolAliases = {json.dumps(aliases, ensure_ascii=False)};\n' + module, encoding='utf-8')


def port_panel():
    port_video_pool_picker()
    for item in (SOURCE / 'pages/bilibot').rglob('*'):
        if not item.is_file():
            continue
        output = PORT / item.relative_to(SOURCE)
        output.parent.mkdir(parents=True, exist_ok=True)
        if item.name == 'styles.css':
            output.write_text(adapt_panel_styles(item.read_text(encoding='utf-8-sig')), encoding='utf-8')
        elif item.suffix in ('.js', '.html'):
            text = item.read_text(encoding='utf-8-sig')
            if item.name == 'app.js':
                text = adapt_panel(text)
            output.write_text(text.replace('AstrBotPluginPage', 'HarmoniaBiliBot').replace('AstrBot', 'DSH'), encoding='utf-8')
        else:
            shutil.copyfile(item, output)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--panel-only', action='store_true')
    if parser.parse_args().panel_only:
        port_panel()
    else:
        main()
