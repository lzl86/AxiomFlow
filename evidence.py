"""Store literature without overwriting existing citations and snapshot model evidence."""

import base64
import hashlib
import json
import os
import re
import tempfile
from pathlib import Path
from urllib.parse import quote, unquote


MAX_UPLOAD_BYTES = 64 * 1024 * 1024
MAX_EXCERPT_CHARS = 6500
TEXT_SUFFIXES = {".txt", ".md", ".markdown", ".json", ".tex"}
LINES_PER_PAGE = 45


def material_info(path):
    stat = path.stat()
    return {
        "name": path.name,
        "title": path.stem,
        "url": f"/materials/{quote(path.name)}",
        "type": "pdf" if path.suffix.lower() == ".pdf" else "markdown",
        "size": stat.st_size,
        "mtime": int(stat.st_mtime * 1000),
    }


def validate_material_name(value):
    name = value.strip() if isinstance(value, str) else ""
    if (not name or name.startswith(".") or re.search(r'[<>:"/\\|?*\x00-\x1f]', name)
            or re.match(r"^(con|prn|aux|nul|com[1-9]|lpt[1-9])\s*\.", name, re.I)):
        raise ValueError("无效的文献文件名")
    if Path(name).suffix.lower() not in TEXT_SUFFIXES | {".pdf"}:
        raise ValueError("仅支持 PDF、TXT、Markdown、JSON 和 TeX 文献")
    return name


def material_path(directory, doc_name):
    # Prefer the literal filename, including percent signs. Older URLs may be encoded.
    name = validate_material_name(doc_name)
    path = directory / name
    if not path.exists() and "%" in name:
        path = directory / validate_material_name(unquote(name))
    if path.is_symlink() or not path.is_file() or path.resolve().parent != directory.resolve():
        raise ValueError(f"找不到原文《{name}》，请恢复文件后重试")
    return path


def save_upload(directory, filename, encoded):
    path = directory / validate_material_name(filename)
    if not isinstance(encoded, str) or not encoded:
        raise ValueError("上传的文献不能为空")
    if len(encoded) > (MAX_UPLOAD_BYTES + 2) // 3 * 4:
        raise ValueError("上传的文献不能超过 64 MiB")
    try:
        raw = base64.b64decode(encoded, validate=True)
    except ValueError as exc:
        raise ValueError("文献上传数据无效") from exc
    if len(raw) > MAX_UPLOAD_BYTES:
        raise ValueError("上传的文献不能超过 64 MiB")
    if path.suffix.lower() == ".pdf":
        if not raw.startswith(b"%PDF-"):
            raise ValueError("文献内容与 PDF 格式不符")
    else:
        try:
            raw.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise ValueError("请将文本文献保存为 UTF-8 后再上传") from exc
        if b"\0" in raw:
            raise ValueError("请选择文本文献")

    # An annotation uses the final URL as its source. Only publish complete
    # files, without replacing a concurrent upload or an existing citation.
    tmp = tempfile.NamedTemporaryFile(dir=directory, prefix=".upload-", delete=False)
    try:
        with tmp:
            tmp.write(raw)
            tmp.flush()
            os.fsync(tmp.fileno())

        # On Windows rename refuses to overwrite. POSIX rename would replace
        # the destination, so create a hard link on that same volume instead.
        publish = os.rename if os.name == "nt" else os.link
        candidate = path
        suffix = 2
        while True:
            try:
                publish(tmp.name, candidate)
                break
            except FileExistsError:
                candidate = path.with_name(f"{path.stem} ({suffix}){path.suffix}")
                suffix += 1
    finally:
        Path(tmp.name).unlink(missing_ok=True)
    return material_info(candidate)


def pdf_reader(source):
    try:
        from pypdf import PdfReader
    except ImportError as exc:
        raise ValueError("请先执行 python -m pip install -r requirements.txt 安装 PDF 解析依赖") from exc
    try:
        return PdfReader(source)
    except Exception as exc:
        raise ValueError("无法解析 PDF，请检查文档是否完整或受密码保护") from exc


def _excerpt(target, total, window, read_page):
    """Allocate space to the target first, then its nearest neighbors in turn."""
    if not 1 <= target <= total or not 0 <= window <= 5:
        raise ValueError("请检查目标页码和邻域范围（最多前后各 5 页）")
    start, end = max(1, target - window), min(total, target + window)
    selected = {}
    budget = MAX_EXCERPT_CHARS
    truncated = False
    for page in sorted(range(start, end + 1), key=lambda p: abs(p - target)):
        header = f"=== 第 {page} 页 ===\n"
        space = budget - len(header) - (2 if selected else 0)
        if space <= 0:
            truncated = True
            break
        text = (read_page(page) or "").strip()
        if not text:
            if page == target:
                raise ValueError("目标页无可提取文字，请检查页码或使用截图识别")
            continue
        selected[page] = header + text[:space]
        if len(text) > space:
            truncated = True
            break
        budget = space - len(text)
    pages = sorted(selected)
    excerpt = "\n\n".join(selected[p] for p in pages)
    return {
        "target_page": target,
        "page_range": [pages[0], pages[-1]],
        "included_pages": pages,
        "total_pages": total,
        "excerpt": excerpt,
        "char_count": len(excerpt),
        "truncated": truncated,
    }


def paper_neighborhood(directory, doc_name, page=1, window=2):
    path = material_path(directory, doc_name)
    if page < 1 or not 0 <= window <= 5:
        raise ValueError("请检查目标页码和邻域范围（最多前后各 5 页）")
    with path.open("rb") as stream:
        version = hashlib.sha256()
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            version.update(chunk)
        stream.seek(0)
        if path.suffix.lower() == ".pdf":
            reader = pdf_reader(stream)
            try:
                evidence = _excerpt(page, len(reader.pages), window, lambda n: reader.pages[n - 1].extract_text())
            except ValueError:
                raise
            except Exception as exc:
                raise ValueError("无法提取 PDF 原文，请检查文档完整性或使用截图识别") from exc
        else:
            lines = stream.read().decode("utf-8-sig").splitlines()
            total = (len(lines) + LINES_PER_PAGE - 1) // LINES_PER_PAGE
            evidence = _excerpt(page, total, window, lambda n: "\n".join(
                lines[(n - 1) * LINES_PER_PAGE:n * LINES_PER_PAGE]
            ))
            evidence["lines_per_page"] = LINES_PER_PAGE
    return {"doc_name": path.name, "doc_sha256": version.hexdigest(), **evidence}


def resolve_anchor(directory, anchor, context=None):
    """Reuse immutable excerpts, including when the original file has since moved.

    Older clients supplied the excerpt separately for the first request. Older
    saved questions have only a target page, so fetch it once before generating.
    """
    if anchor is None and context is None:
        return None
    if any(item is not None and not isinstance(item, dict) for item in (anchor, context)):
        raise ValueError("无效的文献引用记录")
    if anchor and context and any(
        key in anchor and key in context and anchor[key] != context[key]
        for key in ("doc_name", "doc_sha256", "target_page")
    ):
        raise ValueError("文献切片与引用来源不一致")
    source = {**(context or {}), **(anchor or {})}
    name = validate_material_name(source.get("doc_name"))
    page = int(source.get("target_page") or 0)
    if page < 1:
        raise ValueError("文献引用缺少有效的目标页码")
    excerpt = source.get("excerpt")
    if isinstance(excerpt, str) and excerpt.strip() and len(excerpt) <= MAX_EXCERPT_CHARS:
        return source
    snapshot = paper_neighborhood(directory, name, page)
    if source.get("doc_sha256") and snapshot["doc_sha256"] != source["doc_sha256"]:
        raise ValueError("引用的文献版本已更改，请重新选择原文")
    return {**snapshot, "chapterTitle": source.get("chapterTitle")}


def evidence_prompt(anchor):
    page = anchor["target_page"]
    unit = f"（文本每 {LINES_PER_PAGE} 行为一页）" if anchor.get("lines_per_page") else ""
    return (
        f"\n\n【文献研读】《{anchor['doc_name']}》第 {page} 页{unit}及邻近原文。\n"
        "仅将下方原文作为证据。引用时注明实际页码，区分原文、推断和证据不足之处。\n"
        f"原文如下：\n{anchor['excerpt']}\n"
    )

def parse_ai_outline(text, total_pages):
    """Keep model-generated page links inside the actual source document."""
    value = text.strip()
    if value.startswith("```"):
        value = value.split("\n", 1)[-1].rsplit("```", 1)[0].strip()
    items = json.loads(value)
    if not isinstance(items, list):
        raise ValueError("模型返回的目录不是数组")
    outline = []
    for item in items:
        if not isinstance(item, dict) or not isinstance(item.get("title"), str):
            raise ValueError("目录项缺少章节名")
        title = item["title"].strip()
        if not title:
            raise ValueError("目录项缺少章节名")
        page = item.get("page")
        level = item.get("level", 1)
        if type(page) is not int or not 1 <= page <= total_pages:
            page = None
        if type(level) is not int or not 1 <= level <= 6:
            level = 1
        outline.append({"title": title, "page": page, "level": level})
    return outline
