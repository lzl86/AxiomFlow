import hashlib
import io
import sys
import os
import json
import time
import evidence
import re
import socket
import urllib.request
import urllib.error
import urllib.parse
from pathlib import Path
import uuid
from session_store import SessionError, SessionStore, node_by_id, workspace_lock
from graph_validation import generation_context
from http.client import HTTPException
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
from urllib.parse import urlparse

from config_store import (
    ConfigError, DEFAULT_CONFIG, check_revision, open_model, provider_credentials, public_config,
    read_config, sanitize_api_base, save_config,
)

# Windows console encoding guard
if sys.platform.startswith("win") and hasattr(sys.stdout, "reconfigure"):
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

PORT = int(sys.argv[1]) if len(sys.argv) > 1 and sys.argv[1].isdigit() else int(os.environ.get("PORT", 8765))
BASE_DIR = Path(__file__).resolve().parent
PUBLIC_DIR = BASE_DIR / "public"
CUSTOM_DATA = os.environ.get("AXIOMFLOW_DATA_DIR")
DATA_DIR = Path(CUSTOM_DATA).resolve() if CUSTOM_DATA else BASE_DIR / ".axiomflow"
MATERIALS_DIR = (DATA_DIR if CUSTOM_DATA else PUBLIC_DIR) / "materials"
CONFIG_FILE = (DATA_DIR if CUSTOM_DATA else BASE_DIR) / "config.json"
SESSIONS = SessionStore(DATA_DIR / "sessions", None if CUSTOM_DATA else BASE_DIR)

def analyze_api_exception(e: Exception, api_base: str, model: str) -> dict:
    """深度解析 API 与反向代理异常，提供人类可读的学术级诊断建议"""
    reason = getattr(e, "reason", e)
    res = {
        "ok": False,
        "error_type": "generic",
        "error": "请求失败",
        "diagnostics": [],
        "api_base": api_base,
        "model": model
    }
    
    if isinstance(e, urllib.error.HTTPError):
        status_code = e.code
        # Do not relay provider response bodies. They may echo request credentials.
        e.close()
        if 300 <= status_code < 400:
            res["error_type"] = "redirect"
            res["error"] = "模型服务返回重定向，已停止转发密钥和请求内容"
            res["diagnostics"] = ["请核实服务商提供的最终接口地址并直接填写该地址"]
        elif status_code == 401:
            res["error_type"] = "auth_failed"
            res["error"] = "API 密钥认证失败 (401 Unauthorized)"
            res["diagnostics"] = [
                "请检查【API Key】是否已正确填入，且无多余首尾空格",
                "若使用反代/中转服务，请确认该 Key 在中转站内已激活且额度充足",
            ]
        elif status_code == 404:
            res["error_type"] = "model_not_found"
            res["error"] = f"模型或接口路径未找到 (404 Not Found)"
            res["diagnostics"] = [
                f"当前反代服务商可能未接入【{model}】，请在配置中手动输入反代支持的模型名（如 gpt-4o, deepseek-chat 等）",
                f"检查反代地址【{api_base}】路径是否需包含 /v1",
            ]
        elif status_code == 429:
            res["error_type"] = "rate_limit"
            res["error"] = "请求被限频或账户额度耗尽 (429 Too Many Requests)"
            res["diagnostics"] = [
                "当前 API Key 的额度已用尽，或请求并发频率超过了服务商限制",
            ]
        elif status_code in (502, 503, 504):
            res["error_type"] = "proxy_gateway_error"
            res["error"] = f"反代上游网关异常 (HTTP {status_code})"
            res["diagnostics"] = [
                "反向代理服务器已连通，但其后端大模型服务商超时未响应",
                "建议稍后重试，或在配置中切换至其他可用模型/服务商"
            ]
        else:
            res["error"] = f"服务商返回 HTTP {status_code}"
            res["diagnostics"] = ["请检查服务商地址、模型和反代网关日志"]
            
    elif isinstance(reason, (TimeoutError, socket.timeout)) or "timed out" in str(reason).lower():
        res["error_type"] = "timeout"
        res["error"] = "模型服务响应超时"
        res["diagnostics"] = ["检查服务商状态和网络连接，稍后再试"]
    elif isinstance(reason, ConnectionRefusedError):
        res["error_type"] = "connection_refused"
        res["error"] = "模型服务拒绝连接"
        res["diagnostics"] = ["检查服务是否已启动，以及服务商地址和端口号是否正确"]
    elif isinstance(reason, HTTPException):
        res["error_type"] = "network_error"
        res["error"] = "模型服务返回的 HTTP 响应不完整或格式无效"
        res["diagnostics"] = ["请检查接口或代理是否中断连接，稍后再试"]
    elif isinstance(e, urllib.error.URLError) or isinstance(reason, ConnectionError):
        res["error_type"] = "network_error"
        res["error"] = "无法连接到模型服务"
        res["diagnostics"] = ["请检查接口域名、网络连接和代理配置", "使用 HTTPS 时请核对服务商证书"]
    else:
        res["error"] = str(e) if isinstance(e, ConfigError) else "请求失败，请检查接口配置和响应格式"
        res["diagnostics"] = [
            "请前往右上角【⚙️ 引擎与密钥配置】重新核对反代基址与密钥",
            "点击【⚡ 测试连接】进行实时连通性诊断"
        ]
        
    res["diagnostics"] = [d for d in res["diagnostics"] if d]
    return res

def resolve_vision_model(conf):
    """Use only an explicitly selected vision model or the configured main model."""
    return (conf.get("vision_model") or "").strip() or conf["model"]


def completion_text(response):
    """Reject bad upstream responses before any graph write or OCR update."""
    try:
        content = json.load(response)["choices"][0]["message"]["content"]
    except (ValueError, KeyError, TypeError, IndexError) as exc:
        raise SessionError("模型响应格式无效，请检查 Chat Completions 接口。", 502) from exc
    if not isinstance(content, str) or not content.strip():
        raise SessionError("模型未返回有效文本。", 502)
    return content


def get_config():
    return read_config(CONFIG_FILE)


def init_sessions_storage():
    return SESSIONS.initialize()


def _session_query(parsed):
    params = urllib.parse.parse_qs(parsed.query, keep_blank_values=True)
    values = params.get("sessionId", [None])
    if len(values) != 1 or values[0] == "":
        raise SessionError("请指定一个有效的课题。")
    return values[0]


def _json_object(body):
    data = json.loads(body)
    if not isinstance(data, dict):
        raise SessionError("请求正文必须为 JSON 对象。")
    return data


class ThoughtDAGHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(PUBLIC_DIR), **kwargs)

    def translate_path(self, path):
        public = Path(super().translate_path(path))
        relative = public.relative_to(PUBLIC_DIR)
        if relative.parts and relative.parts[0].lower() == "materials":
            if len(relative.parts) == 2:
                try:
                    return str(evidence.material_path(MATERIALS_DIR, relative.name))
                except ValueError:
                    pass
            return str(PUBLIC_DIR / ".unavailable-material")
        return str(public)

    def list_directory(self, path):
        self.send_error(404)
        return None

    def parse_request(self):
        if not super().parse_request():
            return False
        port = self.server.server_port
        suffix = f":{port}" if port != 80 else ""
        host = self.headers.get("Host", "").lower()
        origins = self.headers.get_all("Origin", [])
        if (len(self.headers.get_all("Host", [])) != 1
                or host not in {f"127.0.0.1{suffix}", f"localhost{suffix}"}
                or (origins and origins != [f"http://{host}"])
                or (self.path.startswith("/api/") and
                    self.headers.get("Sec-Fetch-Site", "none") not in {"same-origin", "none"})):
            self.send_error(403, "Only local, same-origin requests are accepted")
            # Closing with a small POST still in flight can reset the socket
            # on Windows before the client reads the 403. Discard at most one
            # buffered read after rejecting it, without parsing the payload.
            if self.command == "POST":
                try:
                    size = int(self.headers.get("Content-Length", "0"))
                    if 0 < size <= 65536:
                        self.connection.settimeout(0.2)
                        self.rfile.read1(size)
                except (ValueError, OSError):
                    pass
            return False
        return True

    def end_headers(self):
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header(
            "Content-Security-Policy",
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
            "worker-src 'self' blob:; img-src 'self' blob: data:; font-src 'self' blob: data:; "
            "frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'none'",
        )
        super().end_headers()

    @property
    def sessions(self):
        return getattr(self.server, "sessions", SESSIONS)

    def _json(self, data, status=200, revision=None):
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        if revision:
            self.send_header("ETag", f'"{revision}"')
        self.end_headers()
        self.wfile.write(body)

    def _handle(self, method):
        try:
            return method()
        except SessionError as exc:
            self._json({"ok": False, "error": str(exc)}, exc.status)
        except (ValueError, TypeError) as exc:
            self._json({"ok": False, "error": str(exc)}, 400)
        except (ConnectionAbortedError, ConnectionResetError, BrokenPipeError):
            return
        except OSError as exc:
            self.log_error("Storage I/O failed: %s", exc)
            self._json({"ok": False, "error": "本地读写失败，请检查权限和可用空间。"}, 500)

    def _model_config(self):
        # A stale tab must not forward research to a newly configured provider.
        conf = get_config()
        check_revision(conf.get("revision"), self.headers.get("X-Config-Revision"))
        return conf

    def _provider_models(self, request=None):
        conf = get_config()
        if request is None:
            request = {"api_base": conf["api_base"]}
        base, key = provider_credentials(conf, request)
        try:
            req = urllib.request.Request(f"{base}/models", headers={"Authorization": f"Bearer {key}"})
            with open_model(req, timeout=8) as response:
                listing = json.load(response)
            models = listing.get("data") if isinstance(listing, dict) else None
            if not isinstance(models, list):
                raise ConfigError("模型接口未返回有效的模型列表")
            names = [item["id"] for item in models
                     if isinstance(item, dict) and isinstance(item.get("id"), str) and item["id"].strip()]
        except Exception as exc:
            diag = analyze_api_exception(exc, base, conf["model"])
            return self._json({**diag, "models": [], "warning": diag["error"]})
        return self._json({"ok": True, "count": len(names), "models": names})

    def do_GET(self):
        return self._handle(self._get)

    def _get(self):
        parsed = urlparse(self.path)
        if parsed.path == "/api/sessions":
            return self._json(self.sessions.list_sessions())
        elif parsed.path == "/api/graph":
            _, graph, version = self.sessions.read(_session_query(parsed))
            return self._json(graph, revision=version["revision"])
        elif parsed.path == "/api/version":
            return self._json(self.sessions.version(_session_query(parsed)))
        elif parsed.path == "/api/config":
            return self._json(public_config(get_config()))

        elif parsed.path == "/api/models":
            return self._provider_models()

        elif parsed.path == "/api/tracers":
            names = sorted(p.stem for p in (PUBLIC_DIR / "tracers").glob("*.js")
                           if not p.is_symlink() and p.is_file() and re.fullmatch(r"[\w-]+", p.stem))
            return self._json({"names": names})

        elif parsed.path == "/api/materials":
            materials_list = []
            for path in MATERIALS_DIR.iterdir():
                if (path.is_file() and not path.is_symlink() and not path.name.startswith(".")
                        and path.suffix.lower() in evidence.TEXT_SUFFIXES | {".pdf"}):
                    materials_list.append(evidence.material_info(path))
            materials_list.sort(key=lambda item: item["mtime"], reverse=True)
            return self._json({"materials": materials_list})

        return super().do_GET()

    def do_POST(self):
        return self._handle(self._post)

    def _post(self):
        parsed = urlparse(self.path)
        content_length = int(self.headers.get("Content-Length", 0))
        max_length = 64 * 1024 * 1024
        if parsed.path == "/api/upload-material":
            max_length = (evidence.MAX_UPLOAD_BYTES + 2) // 3 * 4 + 4096
        if not 0 <= content_length <= max_length:
            raise SessionError("请求内容过大或长度无效。", 413)
        post_data = self.rfile.read(content_length)
        if len(post_data) != content_length:
            raise SessionError("请求传输不完整。")

        if parsed.path == "/api/upload-material":
            req_data = _json_object(post_data)
            material = evidence.save_upload(
                MATERIALS_DIR, req_data.get("filename"), req_data.get("contentBase64")
            )
            return self._json({"ok": True, "material": material})

        elif parsed.path.startswith("/api/sessions/"):
            data = _json_object(post_data or b"{}")
            sid = data.get("sessionId")
            if parsed.path == "/api/sessions/new":
                result = self.sessions.create(data.get("title") or "新研究课题", data.get("graph"))
            elif not sid:
                raise SessionError("未指定课题。")
            elif parsed.path == "/api/sessions/switch":
                result = self.sessions.switch(sid)
            elif parsed.path == "/api/sessions/rename":
                result = self.sessions.rename(sid, data.get("title"), expected_title=data.get("expectedTitle"))
            elif parsed.path == "/api/sessions/delete":
                result = self.sessions.delete(sid, expected=data.get("expected"))
            else:
                raise SessionError("未知操作。", 404)
            return self._json({"ok": True, **result})

        elif parsed.path == "/api/graph":
            graph = _json_object(post_data)
            revision = self.headers.get("If-Match", "").strip('"')
            result = self.sessions.save(_session_query(parsed), graph, revision)
            return self._json({"ok": True, **result}, revision=result["revision"])

        elif parsed.path == "/api/config":
            config = save_config(CONFIG_FILE, _json_object(post_data), self.headers.get("X-Config-Revision"))
            return self._json({"ok": True, "config": config})

        elif parsed.path == "/api/test-connection":
            req_data = _json_object(post_data)
            conf = get_config()
            api_base, api_key = provider_credentials(conf, req_data)
            model = req_data.get("model", conf["model"])
            if not isinstance(model, str) or not model.strip():
                raise ConfigError("请填写主模型名称")
            start_time = time.monotonic()
            payload = {
                "model": model,
                "messages": [{"role": "user", "content": "ping"}],
                "max_tokens": 5,
                "temperature": req_data.get("temperature", 0.1),
            }
            try:
                req = urllib.request.Request(
                    f"{api_base}/chat/completions",
                    data=json.dumps(payload, allow_nan=False).encode("utf-8"),
                    headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
                )
                with open_model(req, timeout=15) as response:
                    result = json.load(response)
                choices = result.get("choices") if isinstance(result, dict) else None
                if (not isinstance(choices, list) or not choices or not isinstance(choices[0], dict)
                        or not isinstance(choices[0].get("message"), dict)):
                    raise ConfigError("服务已响应，但没有返回有效的对话结果，请检查接口地址和模型")
            except Exception as exc:
                return self._json(analyze_api_exception(exc, api_base, model))
            latency_ms = int((time.monotonic() - start_time) * 1000)
            return self._json({
                "ok": True,
                "latency_ms": latency_ms,
                "model": model,
                "sanitized_api_base": api_base,
                "message": f"连接成功！响应延迟: {latency_ms}ms · 模型【{model}】就绪",
            })

        elif parsed.path == "/api/fetch-models":
            return self._provider_models(_json_object(post_data))

        elif parsed.path == "/api/generate":
            req_data = {}
            api_base = ""
            model = ""
            try:
                req_data = _json_object(post_data)
                node_id = req_data.get("nodeId")
                prompt = req_data.get("prompt", "")
                if not isinstance(prompt, str):
                    raise SessionError("提示词必须为文本。")
                neighborhood_context = req_data.get("neighborhood_context")
                source_anchor = req_data.get("source_anchor")
                conf = self._model_config()
                model = req_data.get("model") or conf.get("model", DEFAULT_CONFIG["model"])
                api_base = sanitize_api_base(conf["api_base"])
                api_key = conf.get("api_key", "").strip()
                temp = conf.get("temperature", 0.3)
                req_session_id = req_data.get("sessionId")
                req_session_id, initial, initial_version = self.sessions.read(req_session_id)
                if req_data.get("revision") and req_data["revision"] != initial_version["revision"]:
                    raise SessionError("课题已更新，请确认上下文后重新生成。", 409)
                original = node_by_id(initial, node_id)
                inputs = generation_context(initial, node_id)
                del initial

                try:
                    source_anchor = evidence.resolve_anchor(
                        MATERIALS_DIR, original.get("source_anchor") or source_anchor, neighborhood_context
                    )
                except (TypeError, ValueError) as exc:
                    raise SessionError(str(exc)) from exc
                if source_anchor:
                    prompt += evidence.evidence_prompt(source_anchor)
                if re.search(r"data:image/[^,\s]*;base64,", prompt, re.IGNORECASE):
                    raise SessionError("文字推演不能包含图片编码，请先将截图转录为文本。")

                chat_url = f"{api_base}/chat/completions"
                is_micro_systems = "### 【底层源码与硬件探针公理实证" in prompt or (
                    "【底层微观机制与时序深度推导要求】" in prompt
                )
                if is_micro_systems:
                    sys_prompt = (
                        "你是一位精通计算机体系结构、操作系统内核、底层并发与逆向工程的资深系统架构师。\n"
                        "在面对源码实现、硬件探针与底层系统调用推演时，请展开严密硬核的微观机理推导：\n"
                        "1. 精准剖析并发竞态条件（Race Conditions）、时序交错（Interleaving）与因果不变量；\n"
                        "2. 严密追踪内核信号掩码（Signal Mask）状态翻转、异步信号处理函数（SIGCHLD Handler）的不可预测时序；\n"
                        "3. 剖析进程组拓扑隔离机制（如 setpgid 独立进程组）与前后台作业控制；\n"
                        "4. 若提供了硬件探针与汇编指令，结合具体寄存器（如 %rax, %rip, %rsp）与栈帧内存状态进行交叉核验与论证。\n"
                        "推论逻辑严密自洽，提供工业级深度的因果证明与安全边界分析。"
                    )
                else:
                    sys_prompt = (
                        "你是一位善于化繁为简、生动清晰的学术助手。在解答概念时，请以通俗易懂、重点突出、深入浅出的语言系统解释其核心概念、定义内涵与实际应用，帮助读者快速建立直观理解。除非用户明确要求数学推导，否则无需展开冗长繁复的数学公式与底层微观机理推演。如果提供了上游推演上下文或文献素材，请保持概念的一致性与严谨性。"
                    )

                payload = {
                    "model": model,
                    "messages": [
                        {
                            "role": "system",
                            "content": sys_prompt
                        },
                        {
                            "role": "user",
                            "content": prompt
                        }
                    ],
                    "temperature": temp
                }

                req = urllib.request.Request(
                    chat_url,
                    data=json.dumps(payload).encode("utf-8"),
                    headers={
                        "Authorization": f"Bearer {api_key}" if api_key else "",
                        "Content-Type": "application/json"
                    }
                )

                with open_model(req, timeout=120) as res:
                    answer_text = completion_text(res)

                def complete(graph):
                    node = node_by_id(graph, node_id)
                    if (generation_context(graph, node_id) != inputs
                            or node.get("response") != original.get("response")
                            or node.get("status") != original.get("status")):
                        raise SessionError("生成期间问题、上游证据或答案已变化，未覆盖新内容。", 409)
                    node.update(response=answer_text, status="done")
                    node["generation"] = {
                        "model": model, "timestamp": time.time_ns() // 1_000_000,
                        "userCharacters": len(prompt), "systemCharacters": len(sys_prompt),
                    }
                    if source_anchor:
                        node["source_anchor"] = source_anchor

                _, version = self.sessions.mutate(req_session_id, complete, completed=node_id)
                return self._json({"ok": True, "nodeId": node_id, "response": answer_text,
                                   "model": model, **version})
            except SessionError:
                raise
            except Exception as e:
                diag = analyze_api_exception(e, api_base or "未设置", model or "未指定")
                return self._json(diag, 502)

        elif parsed.path in ("/api/ask", "/api/answer"):
            data = _json_object(post_data)
            node_id = data.get("nodeId")
            revision = data.get("revision")
            if "revision" in data and (not isinstance(revision, str) or not revision or not data.get("sessionId")):
                raise SessionError("按版本更新需要同时指定课题 ID 和有效版本号。")

            def update_node(graph):
                node = node_by_id(graph, node_id)
                if parsed.path == "/api/ask":
                    node.update(status="pending", compiledContext=data.get("compiledContext"))
                else:
                    answer = data.get("response")
                    if not isinstance(answer, str) or not answer.strip():
                        raise SessionError("解答不能为空。")
                    node.update(status="done", response=answer)
                    node["generation"] = {"model": "Bridge", "timestamp": time.time_ns() // 1_000_000}

            _, version = self.sessions.mutate(data.get("sessionId"), update_node, revision=revision,
                                              completed=node_id if parsed.path == "/api/answer" else None)
            return self._json({"ok": True, "nodeId": node_id, **version})

        elif parsed.path == "/api/ocr-formula":
            api_base = ""
            model = ""
            try:
                req_data = _json_object(post_data)
                image_url = req_data.get("imageUrl")
                if (not isinstance(image_url, str) or
                        not re.fullmatch(r"data:image/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+=*", image_url)):
                    raise SessionError("请提供 PNG、JPEG 或 WebP 格式的截图。")
                citation = req_data.get("citation", "文献截框")

                conf = self._model_config()
                api_base = sanitize_api_base(conf["api_base"])
                api_key = conf.get("api_key", "").strip()
                # 智能解析视觉模型 (支持双引擎分发)
                model = resolve_vision_model(conf)
                
                system_prompt = (
                    "你是一个精通学术论文、数学公式与光学成像理论的高级科研助手。\n"
                    "请仔细解析用户提供的论文剪裁图片：\n"
                    "1. 若包含数学公式：请输出标准严密的 LaTeX 表达式（单独一行使用 $$...$$ 格式），并逐一解释公式中各个关键物理符号的含义；\n"
                    "2. 若包含光学光路图、系统架构或曲线图：请简述其工作机制或实验物理结论；\n"
                    "3. 保持输出极简、专业、学术严密，严禁寒暄。"
                )
                
                payload = {
                    "model": model,
                    "temperature": 0.2,
                    "messages": [
                        {"role": "system", "content": system_prompt},
                        {
                            "role": "user",
                            "content": [
                                {"type": "text", "text": f"请解析以下截取自【{citation}】的公式/图表内容："},
                                {"type": "image_url", "image_url": {"url": image_url}}
                            ]
                        }
                    ]
                }
                
                req_body = json.dumps(payload).encode("utf-8")
                url = f"{api_base}/chat/completions"
                req = urllib.request.Request(
                    url,
                    data=req_body,
                    headers={
                        "Content-Type": "application/json",
                        "Authorization": f"Bearer {api_key}" if api_key else ""
                    }
                )
                
                with open_model(req, timeout=45) as resp:
                    answer = completion_text(resp)
                return self._json({"ok": True, "analysis": answer, "model_used": model})
            except SessionError:
                raise
            except Exception as exc:
                return self._json(analyze_api_exception(exc, api_base or "未设置", model or "未指定"), 502)

        elif parsed.path == "/api/probe/gdb-dump":
            req_data = _json_object(post_data or b"{}")
            title = req_data.get("title", "").strip()
            location = req_data.get("location", "").strip()
            registers = req_data.get("registers") or {}
            disassembly = req_data.get("disassembly", "").strip()
            if isinstance(disassembly, str):
                disassembly = disassembly.replace("\\r\\n", "\n").replace("\\n", "\n").strip()
            stack = req_data.get("stack", "").strip()
            if isinstance(stack, str):
                stack = stack.replace("\\r\\n", "\n").replace("\\n", "\n").strip()
            notes = req_data.get("notes", "").strip()
            target_node_id = req_data.get("targetNodeId")
            req_session_id = req_data.get("sessionId")

            def append_probe(graph):
                new_node_id = f"n_probe_{uuid.uuid4().hex}"
                node_title = title or (f"GDB 硬件探针 · {location}" if location else "GDB 硬件探针快照")

                # 计算初始坐标
                x = 60
                y = 80
                target_node = node_by_id(graph, target_node_id) if target_node_id is not None else None
                if target_node:
                    x = max(40, target_node.get("x", 460) - 420)
                    y = target_node.get("y", 100)
                else:
                    # 查找最左侧边界以合理并列
                    existing_probes = [n for n in graph.get("nodes", []) if n.get("kind") in ["hardware_probe", "source_code", "material"]]
                    if existing_probes:
                        last_p = existing_probes[-1]
                        x = last_p.get("x", 60)
                        y = last_p.get("y", 60) + 320
                    elif graph.get("nodes"):
                        first_n = graph["nodes"][0]
                        x = max(40, first_n.get("x", 400) - 420)
                        y = first_n.get("y", 80)

                probe_node = {
                    "id": new_node_id,
                    "kind": "hardware_probe",
                    "title": node_title,
                    "location": location,
                    "registers": registers,
                    "disassembly": disassembly,
                    "stack": stack,
                    "notes": notes,
                    "status": "idle",
                    "x": x,
                    "y": y,
                    "createdAt": int(time.time() * 1000)
                }

                graph.setdefault("nodes", []).append(probe_node)

                # 自动构建拓扑连线
                if target_node:
                    edge_id = f"e_{new_node_id}_{target_node_id}"
                    graph.setdefault("edges", []).append({
                        "id": edge_id,
                        "source": new_node_id,
                        "target": target_node_id,
                        "kind": "solid"
                    })

                return probe_node

            node, version = self.sessions.mutate(req_session_id, append_probe,
                                                 require_unambiguous=target_node_id is not None)
            return self._json({"ok": True, "nodeId": node["id"], "node": node, **version})

        elif parsed.path == "/api/paper-neighborhood":
            req_data = _json_object(post_data)
            snapshot = evidence.paper_neighborhood(
                MATERIALS_DIR, req_data.get("doc_name"),
                int(req_data.get("page", 1)), int(req_data.get("window", 2)),
            )
            return self._json({"ok": True, **snapshot})

        elif parsed.path == "/api/paper-outline":
            req_data = _json_object(post_data)
            try:
                ai_fallback = req_data.get("ai_fallback") is True
                target_path = evidence.material_path(MATERIALS_DIR, req_data.get("doc_name"))
                safe_name = target_path.name
                ext = target_path.suffix.lower()
                # Parse exactly the copy verified against the reader before
                # sending any excerpts to a configured model.
                raw = target_path.read_bytes()
                expected = req_data.get("doc_sha256")
                if expected and hashlib.sha256(raw).hexdigest() != expected:
                    raise SessionError("文献已变化，请重新打开后核对原文。", 409)
                outline_items = []
                source = "native"
                
                if ext == ".pdf":
                    reader = evidence.pdf_reader(io.BytesIO(raw))
                    total_pages = len(reader.pages)
                    
                    if not ai_fallback and reader.outline:
                        def parse_pdf_outline(outline_list, level=1):
                            res = []
                            for item in outline_list:
                                if isinstance(item, list):
                                    res.extend(parse_pdf_outline(item, level + 1))
                                else:
                                    try:
                                        title = getattr(item, "title", str(item)).strip()
                                        try:
                                            dest_page = reader.get_destination_page_number(item) + 1
                                        except Exception:
                                            dest_page = None
                                        res.append({
                                            "title": title,
                                            "page": dest_page,
                                            "level": level
                                        })
                                    except Exception:
                                        pass
                            return res
                        
                        outline_items = parse_pdf_outline(reader.outline)
                    
                    # 无书签也保持本地处理，仅在用户明确选择 AI 目录时才发送原文。
                    if ai_fallback and total_pages > 0:
                        toc_text = ""
                        for p in range(1, min(16, total_pages + 1)):
                            p_txt = reader.pages[p - 1].extract_text() or ""
                            if "目" in p_txt and "录" in p_txt:
                                toc_text += f"\n--- 第 {p} 页 ---\n" + p_txt
                        
                        if not toc_text:
                            for p in range(1, min(6, total_pages + 1)):
                                toc_text += f"\n--- 第 {p} 页 ---\n" + (reader.pages[p - 1].extract_text() or "")[:1500]
                        
                        conf = self._model_config()
                        api_base = conf["api_base"]
                        api_key = conf.get("api_key", "")
                        model = conf["model"]
                        
                        toc_prompt = (
                            "你是一位资深学术文献分析专家。请从以下文献文本中精准提取出结构化章节大纲（包含章、节标题及对应物理页码）。\n"
                            "严格只输出合法的 JSON 数组，严禁任何 Markdown 包裹（不要包含 ```json 标签），格式如下：\n"
                            '[{"title": "1 绪论", "page": 21, "level": 1}, {"title": "1.1 研究背景", "page": 21, "level": 2}]\n'
                            "若无法确切确定页码，page 字段可填 null。\n"
                            f"文献内容如下：\n{toc_text[:7000]}"
                        )
                        chat_url = f"{api_base}/chat/completions"
                        payload = {
                            "model": model,
                            "messages": [{"role": "user", "content": toc_prompt}],
                            "temperature": 0.1
                        }
                        req = urllib.request.Request(
                            chat_url,
                            data=json.dumps(payload).encode("utf-8"),
                            headers={
                                "Authorization": f"Bearer {api_key}",
                                "Content-Type": "application/json"
                            }
                        )
                        try:
                            with open_model(req, timeout=30) as res:
                                raw_ai_text = completion_text(res)
                        except (OSError, HTTPException) as exc:
                            return self._json(analyze_api_exception(exc, api_base, model), 502)
                        try:
                            outline_items = evidence.parse_ai_outline(raw_ai_text, total_pages)
                            source = "ai"
                        except ValueError:
                            return self._json({"ok": False, "error": "模型返回的目录格式无效。"}, 502)
                else:
                    lines = raw.decode("utf-8-sig").splitlines()
                    for idx, line in enumerate(lines):
                        stripped = line.strip()
                        if stripped.startswith("#"):
                            level = len(stripped.split()[0])
                            title = stripped.lstrip("#").strip()
                            outline_items.append({
                                "title": title,
                                "page": idx + 1,
                                "level": level
                            })
                    source = "markdown"
                
                return self._json({
                    "ok": True, "doc_name": safe_name,
                    "outline": outline_items, "source": source,
                })
            except (SessionError, ValueError, OSError):
                raise
            except Exception:
                return self._json({"ok": False, "error": "目录解析失败，请检查文献格式和模型配置。"}, 500)

        self.send_response(404)
        self.end_headers()

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Allow", "GET, HEAD, POST, OPTIONS")
        self.end_headers()


# Some Windows installations assign ephemeral ports as low as 1024. A
# successful bind can still be unusable by the browser (ERR_UNSAFE_PORT).
# Nonprivileged entries from https://fetch.spec.whatwg.org/#port-blocking
_BLOCKED_HTTP_PORTS = {
    1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566,
    6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
}


def browser_server(port, handler=ThoughtDAGHandler):
    """Keep the selected socket bound. Only retry OS-assigned ports."""
    for _ in range(16):
        httpd = ThreadingHTTPServer(("127.0.0.1", port), handler)
        if port or (httpd.server_port >= 1024 and httpd.server_port not in _BLOCKED_HTTP_PORTS):
            return httpd
        httpd.server_close()
    raise OSError("未能分配浏览器可访问的端口，请指定端口号后重试。")


def run_server():
    with workspace_lock(DATA_DIR):
        MATERIALS_DIR.mkdir(parents=True, exist_ok=True)
        unregistered = init_sessions_storage()
        with browser_server(PORT) as httpd:
            print(f"AxiomFlow 已启动 http://127.0.0.1:{httpd.server_port}", flush=True)
            print(f"课题目录 {SESSIONS.directory}", flush=True)
            if unregistered:
                print(f"发现 {len(unregistered)} 个未登记课题文件，可能来自中断的创建或删除。"
                      "请先备份课题目录，核对 index.json，按需使用“恢复副本”。", flush=True)
            try:
                httpd.serve_forever()
            except KeyboardInterrupt:
                print("\n服务已停止。")

if __name__ == "__main__":
    try:
        run_server()
    except (SessionError, OSError) as exc:
        sys.exit(f"AxiomFlow 无法启动，{exc}")
