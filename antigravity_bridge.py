"""
AxiomFlow <-> GDB / NEMU Runtime Probe & Antigravity Bridge
用于在 GDB 运行时调试器、硬件仿真器 (NEMU/QEMU) 与本地 AxiomFlow DAG 画布之间进行无缝状态探针注入与状态同步。

【使用方式 1：GDB 运行时自动注入】
在 Linux / GDB 终端单步调试时加载此脚本：
    (gdb) source antigravity_bridge.py
    (gdb) b eval
    (gdb) c
    (gdb) dump-to-tree "断点命中: eval() fork 返回子进程"
一键将反汇编指令流、16 个通用寄存器物理状态及栈顶物理内存 Dump 挂载至画布。

【使用方式 2：CLI 命令行与测试】
    python antigravity_bridge.py --mock-csapp-eval
    python antigravity_bridge.py --status
    python antigravity_bridge.py --pending
"""

import sys
import os
import json
import time
import argparse
import urllib.request
import urllib.error
from urllib.parse import urlencode, urlsplit

# Windows console encoding guard
if sys.platform.startswith("win") and hasattr(sys.stdout, "reconfigure"):
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

DEFAULT_API_URL = f"http://127.0.0.1:{os.environ.get('PORT', '8765')}/api/probe/gdb-dump"


def workspace_url(api_url):
    parts = urlsplit(api_url)
    return f"{parts.scheme}://{parts.netloc}/api/"


def resolve_session(api_url, session_id=None, *, writing=False):
    if session_id is not None:
        return session_id
    with urllib.request.urlopen(workspace_url(api_url) + "sessions", timeout=10) as response:
        index = json.load(response)
    if writing and len(index["sessions"]) > 1:
        raise ValueError("有多个课题，请用 --session 指定写入目标。")
    return index["activeId"]


def workspace_snapshot(api_url, session_id=None, *, writing=False):
    """Resolve the active ID first, then read that exact session and its ETag together."""
    url = workspace_url(api_url)
    session_id = resolve_session(api_url, session_id, writing=writing)
    query = urlencode({"sessionId": session_id})
    with urllib.request.urlopen(url + "graph?" + query, timeout=10) as response:
        revision = response.headers.get("ETag", "").strip('"')
        if not revision:
            raise ValueError("服务未返回课题版本号，请升级并重启服务。")
        return session_id, revision, json.load(response)


def workspace_request(api_url, session_id=None, *, answer=None):
    """Use the running server as the sole authority for graph changes."""
    if answer is None:
        return workspace_snapshot(api_url, session_id)[2]
    request = urllib.request.Request(
        workspace_url(api_url) + "answer",
        data=json.dumps(dict(answer, sessionId=session_id)).encode("utf-8"),
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(request, timeout=10) as response:
        return json.load(response)


def list_status(graph):
    nodes = graph.get("nodes", [])
    edges = graph.get("edges", [])
    print(f"[*] 当前画布共有 {len(nodes)} 个节点, {len(edges)} 条连线:")
    pending_count = 0
    for n in nodes:
        status_flag = {"pending": "[PENDING]", "stale": "[STALE]", "idle": "[IDLE]"}.get(n.get("status"), "[OK]")
        if n.get("status") == "pending":
            pending_count += 1
        kind = n.get('kind', 'node')
        title = n.get('title', n.get('question', ''))
        print(f"  {status_flag} ({kind}) #{n['id']}: {title}")
    if pending_count > 0:
        print(f"\n[!] 发现 {pending_count} 个等待解答的节点！")
    else:
        print("\n[OK] 当前没有待办节点。")

def get_pending(graph, session_id, revision):
    for n in graph.get("nodes", []):
        if n.get("status") == "pending":
            print(json.dumps({
                "sessionId": session_id,
                "revision": revision,
                "id": n["id"],
                "title": n.get("title", ""),
                "question": n.get("question", ""),
                "compiledContext": n.get("compiledContext", "")
            }, ensure_ascii=False, indent=2))
            return
    print(json.dumps({}, ensure_ascii=False))

def push_probe_to_server(payload, api_url=DEFAULT_API_URL):
    """向本地 AxiomFlow 服务推送硬件探针快照"""
    data_bytes = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        api_url,
        data=data_bytes,
        headers={"Content-Type": "application/json; charset=utf-8"}
    )
    try:
        t0 = time.time()
        with urllib.request.urlopen(req, timeout=5) as resp:
            elapsed_ms = int((time.time() - t0) * 1000)
            res = json.loads(resp.read().decode("utf-8"))
            if res.get("ok"):
                print(f"[+] [SUCCESS] 硬件探针在 {elapsed_ms}ms 内成功推入画布！")
                print(f"    节点 ID: #{res.get('nodeId')}")
                print(f"    标题: {res.get('node', {}).get('title')}")
                return True
            else:
                print(f"[-] 上报失败: {res.get('error')}")
                return False
    except urllib.error.HTTPError as exc:
        hint = "请核对 --session 和 --target。" if exc.code in (400, 404) else "请检查本地服务日志。"
        print(f"[-] 探针请求失败 ({exc.code})，{hint}", file=sys.stderr)
        return False
    except urllib.error.URLError as ue:
        print(f"[-] 无法连接到本地服务 ({api_url}): {ue}")
        print("    请确保先在终端运行 python server.py 服务。")
        return False
    except Exception as e:
        print(f"[-] 推送硬件探针异常: {e}")
        return False

def push_mock_csapp_eval(api_url=DEFAULT_API_URL, target_node_id=None, session_id=None):
    """模拟 CS:APP eval() 在 fork() 之后子进程断点的物理真实寄存器与内存快照"""
    payload = {
        "title": "GDB 断点探针 · eval.c:28 (0x400da2)",
        "location": "eval.c:28 ($pc=0x400da2)",
        "registers": {
            "rax": "0x0000000000000000",
            "rbx": "0x0000000000401200",
            "rcx": "0x00007ffff7fa5d80",
            "rdx": "0x00007fffffffe200",
            "rsi": "0x00007fffffffe190",
            "rdi": "0x0000000000000000",
            "rbp": "0x00007fffffffe240",
            "rsp": "0x00007fffffffe1a0",
            "r8":  "0x0000000000000001",
            "r9":  "0x0000000000000000",
            "r10": "0x0000000000000008",
            "r11": "0x0000000000000246",
            "r12": "0x0000000000400840",
            "r13": "0x00007fffffffe340",
            "r14": "0x0000000000000000",
            "r15": "0x0000000000000000",
            "rip": "0x0000000000400da2",
            "eflags": "0x00000246 [PF ZF IF]"
        },
        "disassembly": (
            "0x400d98 <eval+88>:  callq  0x400920 <fork@plt>\n"
            "=> 0x400d9d <eval+93>:  test   %eax,%eax\n"
            "   0x400d9f <eval+95>:  jne    0x400dc4 <eval+132>\n"
            "   0x400da1 <eval+97>:  mov    -0x40(%rbp),%rsi\n"
            "   0x400da5 <eval+101>: mov    $0x2,%edi\n"
            "   0x400daa <eval+106>: callq  0x400980 <sigprocmask@plt>\n"
            "   0x400daf <eval+111>: xor    %esi,%esi\n"
            "   0x400db1 <eval+113>: xor    %edi,%edi\n"
            "   0x400db3 <eval+115>: callq  0x4009c0 <setpgid@plt>\n"
            "   0x400db8 <eval+120>: mov    -0x20(%rbp),%rdi\n"
            "   0x400dbc <eval+124>: callq  0x400a00 <execve@plt>"
        ),
        "stack": (
            "0x7fffffffe1a0:  0x0000000000401200  0x00007fffffffe2b0\n"
            "0x7fffffffe1b0:  0x0000000000000000  0x0000000000000002\n"
            "0x7fffffffe1c0:  0x0000000000000000  0x00007ffff7fa5d80\n"
            "0x7fffffffe1d0:  0x00007fffffffe240  0x0000000000400da2"
        ),
        "notes": "fork() 返回子进程 (rax=0)，子进程即将恢复原信号掩码 prev_one 并执行 setpgid(0, 0)",
        "targetNodeId": target_node_id,
        "sessionId": session_id,
    }
    print("[*] 正在向 AxiomFlow 发送 CS:APP eval() 真实 GDB 断点探针...")
    return push_probe_to_server(payload, api_url)

# ==========================================
# GDB Python 内部加载与自定义命令注册
# ==========================================
try:
    import gdb
    IN_GDB = True
except ImportError:
    IN_GDB = False

if IN_GDB:
    class DumpToTreeCommand(gdb.Command):
        """将当前断点的寄存器、反汇编及堆栈快照直接推入 AxiomFlow DAG 画布
        用法:
            dump-to-tree [可选备注说明]
        """
        def __init__(self):
            super(DumpToTreeCommand, self).__init__("dump-to-tree", gdb.COMMAND_USER)

        def invoke(self, arg, from_tty):
            note = arg.strip() if arg else ""
            try:
                frame = gdb.selected_frame()
                sal = frame.find_sal()
                location = f"{sal.symtab.filename}:{sal.line}" if (sal and sal.symtab) else f"0x{frame.pc():x}"
            except Exception:
                location = "unknown_location"

            # 抓取 16 个通用寄存器
            registers = {}
            reg_names = ["rax", "rbx", "rcx", "rdx", "rsi", "rdi", "rbp", "rsp", "r8", "r9", "r10", "r11", "r12", "r13", "r14", "r15", "rip", "eflags"]
            for r in reg_names:
                try:
                    val = gdb.parse_and_eval(f"${r}")
                    registers[r] = f"0x{int(val):016x}" if int(val) > 0xffff else f"0x{int(val):x}"
                except Exception:
                    pass

            # 抓取反汇编
            disassembly = ""
            try:
                disassembly = gdb.execute("x/10i $pc-4", to_string=True)
            except Exception:
                try:
                    disassembly = gdb.execute("x/8i $pc", to_string=True)
                except Exception:
                    pass

            # 抓取栈顶
            stack = ""
            try:
                stack = gdb.execute("x/8gx $rsp", to_string=True)
            except Exception:
                pass

            payload = {
                "title": f"GDB 硬件探针 · {location}",
                "location": location,
                "registers": registers,
                "disassembly": disassembly.strip(),
                "stack": stack.strip(),
                "notes": note
            }
            push_probe_to_server(payload)

    # 注册 GDB 命令
    DumpToTreeCommand()
    print("[+] [AxiomFlow] GDB 探针插件已激活！输入指令 `dump-to-tree [备注]` 即可一键推入画布。")

def main():
    parser = argparse.ArgumentParser(description="AxiomFlow GDB Probe & Bridge CLI")
    parser.add_argument("--status", action="store_true", help="查看当前画布状态")
    parser.add_argument("--pending", action="store_true", help="提取等待解答的节点")
    parser.add_argument("--answer", type=str, help="为指定节点写入答案 (配合 --node 使用)")
    parser.add_argument("--node", type=str, help="指定节点 ID")
    parser.add_argument("--mock-csapp-eval", action="store_true", help="推送 CS:APP eval() 经典子进程断点硬件探针")
    parser.add_argument("--target", type=str, help="指定探针连线的目标节点 ID，多课题时需同时指定 --session")
    parser.add_argument("--url", type=str, default=DEFAULT_API_URL, help="AxiomFlow 探针 API 地址")

    parser.add_argument("--session", help="指定课题 ID，查询时默认使用服务端活动课题，多课题回填时必填")
    parser.add_argument("--revision", help="回填 --pending 或 --status 返回的课题版本号，配合 --session 使用")
    args = parser.parse_args()
    if args.revision is not None and (not args.revision or not args.session or args.answer is None):
        parser.error("--revision 需要有效版本号并配合 --session 和 --answer 使用")

    try:
        if args.mock_csapp_eval:
            sid = args.session
            if args.target is not None:
                sid = resolve_session(args.url, sid, writing=True)
            if not push_mock_csapp_eval(args.url, args.target, sid):
                parser.exit(1)
        elif args.answer is not None:
            if not args.node:
                parser.error("--answer 需要同时指定 --node")
            session_id, revision = args.session, args.revision
            if revision is None:
                # Retain direct first answers, but never silently apply old work to a
                # pending request, a restored duplicate or an existing answer.
                session_id, revision, graph = workspace_snapshot(args.url, session_id, writing=True)
                node = next((n for n in graph["nodes"] if n["id"] == args.node), None)
                if node and (node.get("status") == "pending" or node.get("response")):
                    parser.error("回填待办或修改已有答案需要 --session 和 --revision，请先核对 --pending 或 --status")
            workspace_request(args.url, session_id, answer={
                "nodeId": args.node, "response": args.answer, "revision": revision,
            })
            print(f"[+] 节点 #{args.node} 已成功写入推理结果。")
        else:
            session_id, revision, graph = workspace_snapshot(args.url, args.session)
            if args.pending:
                get_pending(graph, session_id, revision)
            else:
                print(f"sessionId={session_id} revision={revision}")
                list_status(graph)
    except urllib.error.HTTPError as exc:
        if exc.code == 409:
            parser.exit(1, "课题版本已变化，未写入答案。请重新读取 --pending 或 --status 并核对内容。\n")
        parser.exit(1, f"课题服务请求失败 ({exc.code})。请核对课题和节点。\n")
    except ValueError as exc:
        parser.exit(1, f"无法处理课题请求。{exc}\n")
    except OSError as exc:
        parser.exit(1, f"无法读取课题服务，请检查 server.py 是否已启动。{exc}\n")


if __name__ == "__main__":
    main()
