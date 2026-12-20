import logging
import os
from pathlib import Path

APP = Path(__file__).resolve().parents[1]
UPSTREAM = APP / "vendor" / "bilibili-ai-bot-native"
STATE = Path(os.environ.get("HARMONIA_BILIBOT_DATA", APP / "runtime/bilibili-ai-bot"))
CACHE = APP.parent / ".cache" / "bilibili-ai-bot" / "runtime"
SETTINGS = STATE / "settings.json"
logger = logging.getLogger("harmonia-bilibot")
logger.addHandler(logging.NullHandler())
logger.propagate = False
