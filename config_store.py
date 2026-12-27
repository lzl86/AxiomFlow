"""Provider credentials stay on the local server, scoped to a normalized API base."""

import json
import re
import threading
import urllib.request
from urllib.parse import urlsplit

from session_store import SessionError, atomic_write_json, file_version


DEFAULT_CONFIG = {
    "api_base": "http://127.0.0.1:8045/v1",
    "api_key": "",
    "model": "local-model",
    "vision_model": "",
    "temperature": 0.3
}
PUBLIC_FIELDS = ("api_base", "model", "vision_model", "temperature")
_lock = threading.RLock()


class ConfigError(ValueError):
    """A validation error that is safe to show in the settings dialog."""


def sanitize_api_base(url):
    if not isinstance(url, str) or not url.strip():
        raise ConfigError("请填写接口基址")
    url = url.strip()
    if re.search(r"[\s\\?#\x00-\x1f\x7f]", url):
        raise ConfigError("接口基址不能包含空白字符、反斜线、查询参数或片段")
    if "://" not in url:
        local = re.match(r"^(?:localhost|127\.0\.0\.1|\[::1\])(?:[/:]|$)", url, re.I)
        url = ("http://" if local else "https://") + url
    try:
        parts = urlsplit(url)
        host = parts.hostname
        port = parts.port
    except ValueError:
        raise ConfigError("请检查接口地址和端口号") from None
    if parts.scheme not in ("http", "https") or not host or parts.username is not None:
        raise ConfigError("请填写不含用户名或密码的 HTTP 或 HTTPS 接口地址")
    if ":" in host:
        host = f"[{host}]"
    if port is not None and port != (443 if parts.scheme == "https" else 80):
        host += f":{port}"
    path = re.sub(r"/(?:chat/completions|models)$", "", parts.path.rstrip("/"))
    return f"{parts.scheme}://{host}{path or '/v1'}"


def _validate_key(key):
    if not isinstance(key, str) or not key.isascii() or re.search(r"[\x00-\x1f\x7f]", key):
        raise ConfigError("请检查 API 密钥，不能含有换行或非 ASCII 字符")
    return key.strip()


def _validate_settings(conf):
    conf["api_base"] = sanitize_api_base(conf.get("api_base"))
    for name in ("model", "vision_model"):
        if not isinstance(conf[name], str):
            raise ConfigError("模型名称必须是文本")
        conf[name] = conf[name].strip()
    if not conf["model"]:
        raise ConfigError("请填写主模型名称")
    temp = conf["temperature"]
    if type(temp) not in (int, float) or not 0 <= temp <= 2:
        raise ConfigError("采样温度应介于 0 和 2 之间")


def check_revision(revision, expected):
    if expected is not None and revision != expected:
        raise SessionError("模型配置已变化。请重新打开模型配置，确认接口和模型后重试。", 409)


def read_config(path):
    with _lock:
        if not path.exists():
            path.parent.mkdir(parents=True, exist_ok=True)
            atomic_write_json(path, DEFAULT_CONFIG)
        try:
            raw = json.loads(path.read_text(encoding="utf-8-sig"))
            revision = file_version(path)["revision"]
        except (ValueError, UnicodeError):
            raise ConfigError("请检查 config.json 的 JSON 格式，原文件已保留") from None
    if not isinstance(raw, dict) or not isinstance(raw.get("provider_keys", {}), dict):
        raise ConfigError("请检查 config.json 的配置格式，原文件已保留")
    # A manually edited legacy config can specify api_key for its current endpoint.
    # On the next save it migrates to the keyed map so changing the URL cannot
    # silently forward a previously stored credential.
    conf = {"model": DEFAULT_CONFIG["model"], "vision_model": "", "temperature": 0.3, **raw}
    _validate_settings(conf)
    keys = {
        sanitize_api_base(base): _validate_key(key)
        for base, key in raw.get("provider_keys", {}).items()
    }
    if "api_key" in raw:
        keys[conf["api_base"]] = _validate_key(raw["api_key"])
    conf["provider_keys"] = {base: key for base, key in keys.items() if key}
    conf["api_key"] = keys.get(conf["api_base"], "")
    conf["revision"] = revision
    return conf


def public_config(conf):
    return {
        **{name: conf[name] for name in PUBLIC_FIELDS},
        "revision": conf["revision"],
        "has_api_key": bool(conf["api_key"]),
        "configured_bases": sorted(conf["provider_keys"]),
    }


def provider_credentials(conf, request):
    """An omitted key reuses this endpoint's key. An explicit empty key clears it."""
    if not isinstance(request, dict):
        raise ConfigError("配置必须是 JSON 对象")
    base = sanitize_api_base(request.get("api_base"))
    key = request.get("api_key", conf["provider_keys"].get(base, ""))
    return base, _validate_key(key)


def save_config(path, updates, expected=None):
    if not isinstance(updates, dict) or updates.keys() - {*PUBLIC_FIELDS, "api_key"}:
        raise ConfigError("配置中包含不支持的字段")
    with _lock:
        conf = read_config(path)
        check_revision(conf.pop("revision"), expected)
        base, key = provider_credentials(conf, {"api_base": conf["api_base"], **updates})
        conf.update(updates)
        conf["api_base"] = base
        conf.pop("api_key", None)
        _validate_settings(conf)
        if key:
            conf["provider_keys"][base] = key
        else:
            conf["provider_keys"].pop(base, None)
        atomic_write_json(path, conf)
        return public_config({**conf, "api_key": key, "revision": file_version(path)["revision"]})


class _NoModelRedirects(urllib.request.HTTPRedirectHandler):
    # Forwarding a model request could disclose credentials and document excerpts.
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def open_model(request, timeout):
    if request.get_header("Authorization", "").strip() in ("", "Bearer"):
        request.remove_header("Authorization")
    return urllib.request.build_opener(_NoModelRedirects()).open(request, timeout=timeout)
