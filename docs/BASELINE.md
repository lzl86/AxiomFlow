# 开发环境与验收

从仓库根目录执行下面的命令。建议用 Python 3.11 至 3.14，开发检查使用 Node.js 22.7 以上或 24 LTS。Node 只用于检查与测试，运行应用无需 npm 安装或前端打包。选用这些 Node 版本是为了让测试能直接导入浏览器使用的 [ES 模块](https://nodejs.org/api/packages.html#syntax-detection)。

## 安装

先建独立虚拟环境。在 Windows PowerShell 中可以直接使用环境内的解释器，避免修改脚本执行策略。

```powershell
py -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements-test.txt
.\.venv\Scripts\python.exe scripts/check.py
```

Linux 和 macOS 可激活虚拟环境后运行。

```sh
python3 -m venv .venv
. .venv/bin/activate
python -m pip install -r requirements-test.txt
python scripts/check.py
```

下文中的 `python` 均指该虚拟环境。只运行应用或非浏览器检查时，安装 [requirements.txt](../requirements.txt) 即可。它包含服务端提取 PDF 和解析目录所需的 pypdf。[requirements-test.txt](../requirements-test.txt) 固定完整测试环境的 Python 依赖版本，包含 Playwright。

## 统一检查

| 命令 | 覆盖范围 |
| --- | --- |
| `python scripts/check_syntax.py` | 只读检查仓库根目录及 public、scripts、tools、tests 内的 Python 和 JS、MJS 源文件。跳过依赖、压缩资源和文献。先用有效及无效模块验证 Node 检查器。 |
| `python scripts/check.py` | 语法检查、Python 单元和本机 HTTP 测试、Node 原生测试。必须安装 pypdf，以免漏掉 PDF 用例。 |
| `python scripts/check.py --browser` | 上述全部检查，再运行 Playwright 浏览器回归。 |

检查脚本会临时设置 `AXIOMFLOW_DATA_DIR`，使用独立课题、临时端口和模拟模型。无需启动服务或提供 API 密钥。任一步失败都会返回非零退出码，终端打印的子命令可用于单独复查。

浏览器测试先读取 `AXIOMFLOW_BROWSER`，否则优先使用 Playwright 自带的 Chromium，Windows 上也可直接使用已安装的 Edge 或 Chrome。按 [Playwright 浏览器说明](https://playwright.dev/python/docs/browsers) 选择其中一种方式。

```powershell
$env:AXIOMFLOW_BROWSER = 'msedge'
.\.venv\Scripts\python.exe scripts/check.py --browser
```

```sh
python -m playwright install chromium
python scripts/check.py --browser
```

浏览器安装只需要执行一次，升级 Playwright 后可能需要重新下载对应的 Chromium。若运行环境已有 Chrome，可设置 `AXIOMFLOW_BROWSER=chrome`。

[GitHub Actions](../.github/workflows/checks.yml) 在拉取请求和 main 分支推送时运行。Ubuntu 使用 Python 3.11、Node 22 运行默认检查，Windows 使用 Python 3.14、Node 24 和[镜像预装的 Edge](https://github.com/actions/runner-images/blob/main/images/windows/Windows2025-Readme.md) 运行完整检查。工作流只读取仓库内容，不需要模型密钥。

## 手动验收

用独立数据目录启动空白工作区。端口参数 `0` 会自动选择空闲端口。在同一个终端重启时只重复第二行，保留数据目录。

```powershell
$env:AXIOMFLOW_DATA_DIR = Join-Path $env:TEMP ([guid]::NewGuid().ToString())
.\.venv\Scripts\python.exe server.py 0
```

```sh
axiomflow_test_dir="$(mktemp -d)"
AXIOMFLOW_DATA_DIR="$axiomflow_test_dir" python server.py 0
```

打开终端打印的本机地址。使用可公开的示例文献，在浅色和深色模式分别检查以下场景。

1. 上传 PDF 和 Markdown，检查目录、翻页、缩放、文字选取和浏览器控制台。切换文献后核对批注来源。
2. 创建问题、拖动卡片、连接与改接节点、尝试形成环、撤销及自动布局。切换课题后确认撤销历史已隔离。
3. 建立五种状态的批注，输入笔记后立即关闭，再次打开、搜索、筛选和跳回来源页。
4. 允许浏览器本地存储时，刷新同一地址，确认主题已恢复。重启服务后打开新地址，确认课题、阅读位置、批注和卡片编辑已恢复。端口变化后浏览器会使用独立的主题设置。
5. 在两个标签页修改相同字段，确认冲突时仍能导出本地副本。切换模型地址，确认未保存的密钥不会随地址切换。

验收后关闭服务。PowerShell 用户在同一窗口运行 `Remove-Item Env:AXIOMFLOW_DATA_DIR` 即可恢复默认工作区路径。自动测试使用本机模拟响应。真实供应商的模型可用性、计费与 OCR 精度需要单独评估。

## 离线组件与许可证

项目自身采用 [MIT 许可证](../LICENSE)。前端直接使用以下发行包中的文件，升级时一并核对此表和随附授权文本。

| 组件 | 发行包 | 本地授权文本 |
| --- | --- | --- |
| Marked | [marked 12.0.1](https://www.npmjs.com/package/marked/v/12.0.1) | [MIT 及上游说明](../public/marked.LICENSE.md) |
| KaTeX 和字体 | [katex 0.16.9](https://www.npmjs.com/package/katex/v/0.16.9) | [MIT](../public/vendor/katex/LICENSE) |
| PDF.js 与 worker | [pdfjs-dist 3.11.174](https://www.npmjs.com/package/pdfjs-dist/v/3.11.174) | [Apache 2.0](../public/vendor/pdfjs/LICENSE) |
| DOMPurify | [dompurify 3.5.2](https://www.npmjs.com/package/dompurify/v/3.5.2) | [Apache 2.0](../public/vendor/dompurify/LICENSE) 或 [MPL 2.0](../public/vendor/dompurify/LICENSE-MPL) |

Python 依赖由 pip 安装。[pypdf](https://pypi.org/project/pypdf/6.21.4/) 使用 BSD-3-Clause，[Playwright](https://pypi.org/project/playwright/1.62.0/) 使用 Apache 2.0。
