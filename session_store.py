"""File-backed workspace for a single local ThreadingHTTPServer.

The index owns membership and the last opened session. Each graph is authoritative
for its own data. File operations share a lock; model/network I/O never holds it.
"""
import json
import os
import re
import tempfile
import threading
import time
import uuid
from contextlib import contextmanager
from pathlib import Path

from graph_validation import validate_graph, validate_records
from answer_history import inputs_by_node, invalidate_answers


class SessionError(Exception):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


@contextmanager
def workspace_lock(directory):
    """One writer process per data directory, released by the OS on exit."""
    directory.mkdir(parents=True, exist_ok=True)
    with (directory / ".server.lock").open("a+b") as handle:
        try:
            if os.name == "nt":
                import msvcrt
                handle.seek(0)
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            raise SessionError("无法锁定数据目录。请关闭同一工作区的其他服务，或指定独立的 AXIOMFLOW_DATA_DIR。", 503) from exc
        yield


def atomic_write_json(path, data):
    """Replace a complete JSON document, even on Windows. Preserve the old file on failure."""
    path = Path(path)
    tmp = tempfile.NamedTemporaryFile(
        mode="w", encoding="utf-8", dir=path.parent, prefix=".saving-", delete=False
    )
    try:
        with tmp:
            json.dump(data, tmp, ensure_ascii=False, allow_nan=False, indent=2)
            tmp.write("\n")
            tmp.flush()
            os.fsync(tmp.fileno())
        os.replace(tmp.name, path)
    finally:
        Path(tmp.name).unlink(missing_ok=True)


def read_json(path):
    try:
        with path.open(encoding="utf-8-sig") as stream:
            data = json.load(stream)
        if not isinstance(data, dict):
            raise ValueError()
        return data
    except (OSError, ValueError) as exc:
        raise SessionError(f"无法读取 {path.name}，请检查文件或恢复备份。", 500) from exc


def file_version(path):
    # Atomic replacement changes file identity even on coarse timestamp filesystems.
    try:
        stat = path.stat()
    except FileNotFoundError as exc:
        raise SessionError("课题文件缺失，请检查数据目录。", 500) from exc
    return {"revision": f"{stat.st_ino:x}-{stat.st_mtime_ns:x}-{stat.st_size:x}",
            "mtime": stat.st_mtime}


def node_by_id(graph, node_id):
    for node in graph["nodes"]:
        if node.get("id") == node_id:
            return node
    raise SessionError("节点不存在或已删除。", 404)


def _title(value):
    if not isinstance(value, str) or not value.strip():
        raise SessionError("标题不能为空。")
    return value.strip()


def _session_path(directory, sid):
    if not isinstance(sid, str) or not re.fullmatch(r"session_[A-Za-z0-9_-]{1,96}", sid):
        raise SessionError("课题 ID 无效。")
    path = directory / (sid + ".json")
    if path.is_symlink() or path.resolve().parent != directory.resolve():
        raise SessionError("课题文件不在存储目录中。")
    return path


def _index_at(path):
    idx = read_json(path)
    sessions = idx.get("sessions")
    if not isinstance(sessions, list) or not sessions:
        raise SessionError("课题索引为空或损坏。", 500)
    seen = set()
    for entry in sessions:
        sid = entry.get("id") if isinstance(entry, dict) else None
        _session_path(path.parent, sid)
        if sid in seen or not isinstance(entry.get("title"), str):
            raise SessionError("课题索引包含重复编号或无效标题。", 500)
        seen.add(sid)
    if idx.get("activeId") not in seen:
        raise SessionError("活动课题未登记。", 500)
    return idx


def _read_graph(path):
    graph = read_json(path)
    try:
        validate_records(graph)
    except ValueError as exc:
        raise SessionError(f"{path.name} 载入失败，{exc}。原始文件已保留。", 500) from exc
    return graph


class SessionStore:
    def __init__(self, directory, legacy_root=None):
        self.directory = Path(directory)
        self.index = self.directory / "index.json"
        self.legacy_root = Path(legacy_root) if legacy_root else None
        self._lock = threading.RLock()
        self._counts = {}

    def initialize(self):
        """Import once, publishing the index last. Report unindexed files for manual recovery."""
        with self._lock:
            self.directory.mkdir(exist_ok=True, parents=True)
            if self.index.exists():
                idx = _index_at(self.index)
                return self._unregistered(self.directory, {entry["id"] for entry in idx["sessions"]})
            old = self.legacy_root
            src = old / "sessions" if old else None
            idx = _index_at(src / "index.json") if src and (src / "index.json").exists() else None
            # Never publish a new index that silently hides restored files. Only
            # an interrupted seed whose files match the source can resume.
            if not idx and src and src.is_dir():
                self._check_import_files(src, set())
            expected = {entry["id"] for entry in idx["sessions"]} if idx else {"session_default"}
            self._check_import_files(self.directory, expected)
            if idx:
                for entry in idx["sessions"]:
                    sid = entry["id"]
                    source = _session_path(src, sid)
                    try:
                        graph = _read_graph(source)
                    except SessionError:
                        if _session_path(self.directory, sid).exists():
                            raise SessionError("索引缺失且无法核对已有课题，请先恢复 index.json。", 500)
                        # Keep its index entry so a missing or malformed legacy
                        # session can be restored without hiding healthy ones.
                        print(f"[!] {source.name} 无法导入，原件已保留。")
                        continue
                    self._seed(sid, graph)
            else:
                sid = "session_default"
                graph = {"nodes": [], "edges": [], "annotations": []}
                if old and (old / "graph.json").exists():
                    graph = _read_graph(old / "graph.json")
                self._seed(sid, graph)
                title = graph.get("project") or next(
                    (n["title"] for n in graph["nodes"] if n.get("title")), "新研究课题")
                idx = {"activeId": sid, "sessions": [self._metadata(sid, title, graph)]}
            atomic_write_json(self.index, idx)
            return []

    @staticmethod
    def _unregistered(directory, expected):
        return sorted(path.name for path in directory.glob("session_*.json")
                      if path.stem not in expected and path.is_file() and not path.is_symlink())

    @classmethod
    def _check_import_files(cls, directory, expected):
        if cls._unregistered(directory, expected):
            raise SessionError(
                f"{directory} 缺少 index.json，但仍有课题文件。请先备份该目录，再恢复对应索引。", 500
            )

    def _seed(self, sid, graph):
        dest = _session_path(self.directory, sid)
        if dest.exists():
            if _read_graph(dest) != graph:
                raise SessionError("发现未登记的课题数据，已停止导入以避免覆盖。", 500)
        else:
            atomic_write_json(dest, graph)

    @staticmethod
    def _metadata(sid, title, graph):
        now = time.time_ns() // 1_000_000
        return {"id": sid, "title": title, "createdAt": now, "updatedAt": now,
                "nodeCount": len(graph["nodes"])}

    def _lookup(self, sid=None):
        idx = _index_at(self.index)
        if sid is None:
            sid = idx["activeId"]
        path = _session_path(self.directory, sid)
        entry = next((e for e in idx["sessions"] if e["id"] == sid), None)
        if entry is None:
            raise SessionError("课题不存在或已删除。", 404)
        return idx, entry, path

    def list_sessions(self):
        with self._lock:
            idx = _index_at(self.index)
            for entry in idx["sessions"]:
                sid = entry["id"]
                path = _session_path(self.directory, sid)
                entry["revision"] = None
                try:
                    version = file_version(path)
                    entry["revision"] = version["revision"]
                    if self._counts.get(sid, (None,))[0] != version["revision"]:
                        self._counts[sid] = version["revision"], len(_read_graph(path)["nodes"])
                    entry["nodeCount"] = self._counts[sid][1]
                    entry["updatedAt"] = int(version["mtime"] * 1000)
                except SessionError:
                    entry["unavailable"] = True
            return idx

    def create(self, title, snapshot=None):
        title = _title(title)
        with self._lock:
            idx = _index_at(self.index)
            uid = uuid.uuid4().hex
            sid = "session_" + uid
            graph = {"version": "1.0.0", "project": title, "annotations": [], "edges": [],
                     "nodes": [{"id": "n_q_" + uid, "kind": "question", "title": title,
                                "question": "", "response": "", "status": "idle",
                                "x": 240, "y": 160}]}
            if snapshot is not None:
                validate_graph(snapshot)
                graph = dict(snapshot, project=title)
            entry = self._metadata(sid, title, graph)
            self._seed(sid, graph)
            idx["sessions"].insert(0, entry)
            idx["activeId"] = sid
            atomic_write_json(self.index, idx)
            return {"activeId": sid, "session": entry}

    def switch(self, sid):
        with self._lock:
            idx, entry, path = self._lookup(sid)
            _read_graph(path)
            idx["activeId"] = sid
            atomic_write_json(self.index, idx)
            return {"activeId": sid, "session": entry}

    def rename(self, sid, title, *, expected_title=None):
        with self._lock:
            idx, entry, _ = self._lookup(sid)
            if expected_title is not None and expected_title != entry["title"]:
                raise SessionError("课题名称已经变化，请确认新名称后再重命名。", 409)
            entry["title"] = _title(title)
            entry["updatedAt"] = time.time_ns() // 1_000_000
            atomic_write_json(self.index, idx)
            return {"session": entry}

    def delete(self, sid, *, expected=None):
        with self._lock:
            idx, entry, path = self._lookup(sid)
            if len(idx["sessions"]) <= 1:
                raise SessionError("至少需要保留一个研究课题。")
            if expected is not None:
                # Compare the row the user confirmed under the same lock as the
                # index update. A restore can replace a previously missing file.
                if not isinstance(expected, dict) or "revision" not in expected:
                    raise SessionError("请刷新课题列表再确认删除。")
                revision = file_version(path)["revision"] if path.exists() else None
                if expected.get("title") != entry["title"] or expected["revision"] != revision:
                    raise SessionError("课题内容或名称已变化，未删除。请核对最新版本后再操作。", 409)
            idx["sessions"].remove(entry)
            # A different tab's active session may have become unreadable.
            # Keep it if healthy, otherwise find a readable successor before unlinking.
            for candidate in sorted(idx["sessions"], key=lambda item: item["id"] != idx["activeId"]):
                try:
                    _read_graph(_session_path(self.directory, candidate["id"]))
                except SessionError:
                    continue
                idx["activeId"] = candidate["id"]
                break
            else:
                raise SessionError("其余课题均无法读取，请先新建课题或恢复其余课题。")
            atomic_write_json(self.index, idx)
            self._counts.pop(sid, None)
            try:
                path.unlink(missing_ok=True)
            except OSError:
                idx["warning"] = "已从列表删除，但磁盘文件未能清理。"
            return idx

    def version(self, sid):
        with self._lock:
            _, entry, path = self._lookup(sid)
            return {**file_version(path), "title": entry["title"]}

    def read(self, sid):
        with self._lock:
            _, entry, path = self._lookup(sid)
            graph = _read_graph(path)
            graph["project"] = entry["title"]
            return entry["id"], graph, file_version(path)

    def save(self, sid, graph, revision):
        if not revision:
            raise SessionError("保存缺少版本号，请刷新后重试。", 428)
        with self._lock:
            _, entry, path = self._lookup(sid)
            if revision != file_version(path)["revision"]:
                raise SessionError("课题已在其他位置更新，请合并改动。", 409)
            graph["project"] = entry["title"]
            return self._write(path, graph, inputs_by_node(_read_graph(path)))

    def mutate(self, sid, change, *, completed=None, revision=None, require_unambiguous=False):
        """Apply a small edit, optionally requiring the exact snapshot the caller read."""
        with self._lock:
            idx, _, path = self._lookup(sid)
            if require_unambiguous and sid is None and len(idx["sessions"]) > 1:
                raise SessionError("存在多个课题，请用 sessionId 指定目标课题。")
            if revision is not None and revision != file_version(path)["revision"]:
                raise SessionError("课题已更新，请重新读取并核对待办。", 409)
            graph = _read_graph(path)
            before = inputs_by_node(graph)
            result = change(graph)
            return result, self._write(path, graph, before, completed)

    @staticmethod
    def _write(path, graph, before, completed=None):
        validate_graph(graph)
        updates = invalidate_answers(before, graph, completed)
        atomic_write_json(path, graph)
        return {**file_version(path), **updates}
