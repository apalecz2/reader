"""Provider profiles. Edit providers.json (created on first run) to add models or change defaults.

A profile names a model and how to drive it:
  type      claude-cli | openai-compat | anthropic
  strategy  json   one JSON reply per window; window = whole book by default (long-context models)
            tools  small windows driven through tool calls (small/cheap models)
"""

from __future__ import annotations

import json
import os
from pathlib import Path

from .ai.base import ModelError
from .ai.models.anthropic_api import AnthropicAPI
from .ai.models.claude_cli import ClaudeCli
from .ai.models.openai_compat import OpenAICompat
from .ai.processors import JsonProcessor, ToolProcessor, Voting

HERE = Path(__file__).resolve().parent
PROFILES_FILE = HERE / "providers.json"

GEMINI = "https://generativelanguage.googleapis.com/v1beta/openai/"
DEFAULT_PROFILES = {
    "claude-cli-haiku": {"type": "claude-cli", "model": "haiku", "strategy": "json",
                         "note": "Recommended: Claude subscription via Claude Code; whole book in one call"},
    "claude-cli": {"type": "claude-cli", "model": "sonnet", "strategy": "json",
                   "note": "Sonnet via Claude Code; no more accurate than Haiku in tests, uses more of your limits"},
    "gemini-flash-lite": {"type": "openai-compat", "base_url": GEMINI, "model": "gemini-2.5-flash-lite",
                          "key_env": "GEMINI_API_KEY", "strategy": "tools", "window_chars": 12000,
                          "price_in": 0.10, "price_out": 0.40, "note": "Cheap; small windows with tools"},
    "gemini-flash-lite-json": {"type": "openai-compat", "base_url": GEMINI, "model": "gemini-2.5-flash-lite",
                               "key_env": "GEMINI_API_KEY", "strategy": "json", "window_chars": 40000,
                               "price_in": 0.10, "price_out": 0.40, "note": "Cheap; JSON per window, no tools"},
    "anthropic-haiku": {"type": "anthropic", "model": "claude-haiku-5-5", "strategy": "json",
                        "note": "Anthropic API key or `ant auth login`; whole book in one call"},
    "ollama": {"type": "openai-compat", "base_url": "http://localhost:11434/v1", "model": "qwen3:4b",
               "strategy": "json", "schema": True, "window_chars": 8000, "note": "Local model via Ollama"},
}


def load_env() -> None:
    """Read KEY=value lines from skip_marker/.env (gitignored) without overriding the real environment."""
    for f in (HERE / ".env", HERE.parent.parent / ".env"):
        if f.is_file():
            for line in f.read_text().splitlines():
                line = line.strip()
                if line and not line.startswith("#") and "=" in line:
                    k, v = line.split("=", 1)
                    os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))


def profiles() -> dict:
    if not PROFILES_FILE.exists():
        PROFILES_FILE.write_text(json.dumps(DEFAULT_PROFILES, indent=2) + "\n")
    try:
        return json.loads(PROFILES_FILE.read_text())
    except ValueError as e:
        raise SystemExit(f"{PROFILES_FILE} is not valid JSON: {e}") from None


def readiness(p: dict) -> tuple[bool, str]:
    t = p.get("type")
    if t == "claude-cli":
        return (True, "claude found") if ClaudeCli.available(p.get("binary", "claude")) else (False, "claude not on PATH")
    if t == "openai-compat":
        env = p.get("key_env")
        if env and not os.environ.get(env):
            return False, f"set {env} in skip_marker/.env"
        return True, "ready"
    if t == "anthropic":
        try:
            import anthropic  # noqa: F401
        except ImportError:
            return False, "pip install anthropic"
        return True, "ready (needs ANTHROPIC_API_KEY or `ant auth login`)"
    return False, f"unknown type {t!r}"


def build_model(p: dict):
    t = p.get("type")
    if t == "claude-cli":
        return ClaudeCli(model=p.get("model", "sonnet"), binary=p.get("binary", "claude"),
                         max_budget_usd=p.get("max_budget_usd"), effort=p.get("effort"))
    if t == "openai-compat":
        return OpenAICompat(model=p["model"], base_url=p["base_url"], key_env=p.get("key_env"),
                            tools=p.get("tools", True), schema=p.get("schema", True),
                            price_in=p.get("price_in", 0.0), price_out=p.get("price_out", 0.0),
                            max_tokens=p.get("max_tokens", 8192), extra=p.get("extra"))
    if t == "anthropic":
        return AnthropicAPI(model=p.get("model", "claude-haiku-5-5"), effort=p.get("effort"))
    raise ModelError(f"unknown provider type {t!r}")


def build_processor(p: dict, votes: int = 1):
    model = build_model(p)
    temp = p.get("temperature", 0.8 if votes > 1 else None)
    if p.get("type") == "anthropic":
        temp = None  # current Claude models reject sampling parameters
    if p.get("strategy") == "tools":
        proc = ToolProcessor(model, window_chars=p.get("window_chars", 12000), temperature=temp)
    else:
        proc = JsonProcessor(model, window_chars=p.get("window_chars", 1_500_000), temperature=temp)
    return Voting(proc, votes) if votes > 1 else proc
