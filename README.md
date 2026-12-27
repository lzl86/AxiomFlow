# ⚡ AxiomFlow

AxiomFlow 是本地运行的文献阅读与研究画布。你可以把原文摘录、问题、回答、代码和批注组织成有向无环图（DAG），用连线指定下一次提问要参考的内容。

例如，读到论文中的一张对照表时，可以摘录实验条件，分别追问“样本如何筛选”和“结果能否推广”，再把两条分支连接到一个总结问题。生成前可以预览画布提示词。修改上游内容后，失去原有依据的回答会保留在画布上并标明“依据已变”，后续推演跳过这些旧回答。请对照原始文献核查模型给出的结论、公式和引用。

## 启动

建议使用 Python 3.11 至 3.14 和近期版本的 Edge 或 Chrome。运行应用无需安装 Node.js 或构建前端。

```sh
git clone https://github.com/lzl86/AxiomFlow.git
cd AxiomFlow
```

在 Windows PowerShell 中执行

```powershell
py -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe server.py
```

在 macOS 或 Linux 中执行

```sh
python3 -m venv .venv
. .venv/bin/activate
python -m pip install -r requirements.txt
python server.py
```

打开 [http://127.0.0.1:8765](http://127.0.0.1:8765)。以下示例中的 `python` 指虚拟环境的解释器。在 PowerShell 中可用 `.\.venv\Scripts\python.exe`。要更换端口，运行 `python server.py 8766`，或设置环境变量 `PORT`。命令行端口优先。按 Ctrl+C 停止服务。

### 使用独立数据目录

默认启动会导入仓库中的研究课题。若希望从空白工作区开始，在启动前将 `AXIOMFLOW_DATA_DIR` 设为独立目录。建议选择仓库之外、自己有读写权限的位置。

```powershell
$env:AXIOMFLOW_DATA_DIR = "D:\Research\AxiomFlowData"
.\.venv\Scripts\python.exe server.py
```

```sh
AXIOMFLOW_DATA_DIR="/path/to/research-data" python server.py
```

该模式下，课题、文献和配置均存放在指定目录内，不会自动导入示例。下次启动请使用相同路径。一个数据目录同一时间只能由一个服务进程写入，可以打开多个浏览器标签页。

## 从阅读到提问

1. 点左上角的菜单或按 Ctrl+B，新建课题。用“+ 科研问题”添加问题，拖动端口连接上下游。“整理排版”会移动节点，缩放区的适配按钮只调整视图。
2. 在“文献阅读器”中上传 PDF 或 Markdown。单个文献上限为 64 MiB，同名上传会保留不同副本。可以在原文上选取文字、添加批注、定位出处或发起追问。
3. 打开问题卡片，检查所选上游和提示词。需要模型时先完成下方配置。文献提问会用到文献片段，服务端也会在实际请求中加入系统指令及相关证据。
4. PDF 截图识别会保存原图、文献位置和转录文本。核对公式后可以手动修订。若识别过程中已修改文本，新的转录结果需确认后才会覆盖手稿。
5. 修改证据后，按从上游到下游的顺序重新生成受影响的回答。批注和回答可追溯到保存时的上下文，原文献仍需自行留存。

从回答里选取的文字会标为画布摘录并保留来源，不会自动连回原问题。原文证据与其他回答分开展示。切换课题时如果截图仍在识别，可取消切换继续编辑，或确认等待识别及保存结束。

## 模型与资料范围

本地阅读、编辑画布和批注无需模型密钥。使用模型前，打开“模型配置”，填写兼容 OpenAI Chat Completions 的接口基址和实际可用的模型 ID。默认的 `http://127.0.0.1:8045/v1` 和 `local-model` 是示例值。项目不附带模型服务。可选的模型列表接口为 `GET /models`，服务商预设仅供参考。未指定视觉模型时使用主模型，截图识别要求所选模型支持图片输入。

- 测试连接会向所选服务发送短请求。生成回答会发送问题及相关上下文，截图识别会发送选区图片，使用 AI 提取目录会发送文献节选。这些调用可能产生费用。请先确认服务商和资料使用权限。
- 服务仅监听本机回环地址，适合可信的单用户环境。请勿将它转发到公网。接口配置和密钥以明文存放于本机 `config.json`。密钥按接口基址分别保存，设置页不会回显已保存的值。可从 [配置示例](config.example.json) 开始，已有配置时请勿覆盖。
- 旧版浏览器中的密钥缓存需要自行备份并显式清理。新版不会自动使用该缓存。请勿提交或分享真实配置、研究数据或含私人信息的截图。

## 保存、迁移与恢复

| 内容 | 默认路径 | 指定数据目录后的相对路径 |
| --- | --- | --- |
| 课题索引、画布、批注和阅读位置 | `.axiomflow/sessions/` | `sessions/` |
| 原始文献 | `public/materials/` | `materials/` |
| 接口与密钥 | `config.json` | `config.json` |

- 默认模式第一次启动时优先复制旧的 `sessions/index.json` 及课题文件。没有旧索引时尝试导入 `graph.json`。原件保留，此后以新目录为准。返回旧版本前请另存新数据。
- 在课题菜单中“导出当前课题”可下载画布 JSON，含批注、转录和截图。使用“恢复副本”会校验文件并新建独立课题。原文献需单独复制到资料库。仅导入可信副本。
- 阅读器会分文献保留位置。同一课题可以在两个窗口对照阅读不同文献，新打开的窗口默认恢复最后保存的文献。新版批注、截图和邻域研读记录带有原文的 SHA-256 摘要。同名文件内容不一致时请打开或上传正确版本，阅读器会核对内容再定位。历史记录缺少摘要时，仅能根据已有引用、文件名或标题匹配，请保留原文件名并手工核对出处。
- 不同窗口同时编辑会尝试合并互不冲突的字段。若出现“未保存”，请保留当前页面，先导出副本，再重试或另存为新课题。放弃本地修改会重新加载磁盘上的版本。
- 个别课题文件缺失或损坏时，应用会保留原件并尝试打开其他可读课题。索引损坏，或缺少索引且无法确认已有文件是否来自中断的导入时，服务会停止加载。请先停止服务，备份整个目录，再从已知可用的备份恢复对应的索引和课题文件。
- 多窗口使用时，如果其他页面更改了模型配置，旧页面会暂停发送资料。请重新打开模型配置并确认服务地址。
- 做完整备份时先确认保存成功并停止服务，再复制表中所列目录。密钥文件应另行妥善保管。

## 命令行与开发

保持本地服务运行，在另一终端用桥接工具读取待办。查询默认读取服务端活动课题，也可用 `--session` 指定课题 ID。

```sh
python antigravity_bridge.py --status
python antigravity_bridge.py --pending
python antigravity_bridge.py --session "<sessionId>" --node "<id>" --revision "<revision>" --answer "你的解答"
```

`--pending` 返回第一条待办的 JSON，没有待办时返回 `{}`。把第三行的三个占位符替换为同一次查询返回的 `sessionId`、`id`、`revision`，即使浏览器切换课题也会写回原课题。课题版本发生变化时，写入会被拒绝。请重新查询并核对问题和依据，再决定是否回填。

主动修改已有答案时，用 `--status --session "<sessionId>"` 查看当前节点和版本号。只有为无答案且未列入待办的节点首次写入时，才能省略 `--revision`。存在多个课题时，写入必须指定 `--session`。

使用 `--mock-csapp-eval --target "<节点 ID>"` 时，如果有多个课题，还须添加 `--session "<课题 ID>"`。目标节点不存在时不会新增探针。

服务使用非默认端口时，可在桥接终端设置同一 `PORT`，或传入 `--url http://127.0.0.1:8766/api/probe/gdb-dump`。桥接工具通过本地服务读写，不直接编辑旧版图谱文件。

### 创建教学演示

在仓库根目录运行下列命令，生成一个可修改的三步示例。

```sh
python tools/create_tracer.py --name spring_demo --title "弹簧实验"
```

编辑生成的 `public/tracers/spring_demo.js`，在画布上添加“微观沙盒”卡片，打开右侧检查器并选择 `spring_demo`。已有页面修改过模块后请刷新。该目录中的 JavaScript 会直接在应用页面执行，只放置可信代码。迁移自定义演示时还需单独复制模块文件。

### 检查与测试

开发检查需要 Node.js 22.7 以上或 24。完整回归需安装 Playwright，并提供可用浏览器。

```sh
python -m pip install -r requirements-test.txt
python scripts/check.py
python scripts/check.py --browser
```

详见[开发环境与验收](docs/BASELINE.md)、[架构决策记录](docs/adrs/)与[操作指南](docs/METHODOLOGY-认知工效与分流诊断操作指南.md)。部分历史设计记录描述旧版本行为，当前的存储和配置方式以本页为准。

## 许可

项目采用 [MIT License](LICENSE)。随仓库分发的前端依赖及其许可列在[开发文档](docs/BASELINE.md)中。
