# 本地简历岗位匹配网页

一个本地运行的网页原型：粘贴岗位描述，或从已登录 Chrome 的 Boss 岗位页导入岗位描述，使用默认简历或上传文字型简历 PDF 后，可分别生成简历-JD 连线匹配图，或生成发给招聘者的简短介绍语。

## 安装与启动

```bash
git clone https://github.com/SpongeSheep/resume-job-matcher-local.git
cd resume-job-matcher-local
npm install
npm start
```

需要 Node.js 20.19 或更高版本。启动后打开：

```text
http://localhost:5177
```

## 模型配置

页面里填写 OpenAI-compatible 的中国模型接口配置，例如：

- DeepSeek：`https://api.deepseek.com`，模型 `deepseek-chat`
- Kimi：`https://api.moonshot.cn/v1`，模型按账号可用模型填写
- GLM：填写对应 OpenAI-compatible base URL 和模型名

也可以选择 `local-demo` 作为无密钥试跑模式。它只做关键词启发式匹配，适合验证文件生成流程，不代表真实语义匹配质量。

API Key 只保存在当前浏览器的 localStorage。点击“保存密钥”后，会按模型提供方分别保存默认密钥。

## Boss Chrome 扩展导入

首次使用需要安装本地扩展：

1. 打开 Chrome 扩展管理页：`chrome://extensions/`
2. 开启右上角“开发者模式”。
3. 点击“加载已解压的扩展程序”。
4. 选择项目里的 `browser-extension/boss-capture/` 文件夹。

使用时，在已登录且能正常打开的 Boss 直聘岗位详情页点击右下角“导入匹配工具”。扩展会把当前页面中从“岗位职责/工作内容/任职要求”等正文开始的岗位文本发送到本地服务，并打开 `http://127.0.0.1:5177/?captureId=...` 自动填入岗位描述。扩展只读取当前页面文本，不读取 Cookie，不自动投递或沟通。

## 输出与历史

每次任务会保存在：

```text
data/jobs/<jobId>/
```

包含：

- `job.txt`
- `original.pdf`
- 匹配图任务：`match-report.json`、`match-map.pdf`
- 介绍语任务：`intro.txt`
- `meta.json`

## 当前输出逻辑

- 岗位描述支持两种输入：直接粘贴文本，或通过本地 Chrome 扩展从 Boss 直聘岗位页导入。
- Chrome 扩展导入内容保存在本机 `data/private/browser-captures/`，不进入匹配历史；只有用户继续生成匹配图或介绍语时，才会保存为任务输入。
- 默认简历保存在本机 `data/private/default-resume.pdf`；页面可选择 PDF 并保存为默认。生成任务时如果没有选择 PDF，会自动使用默认简历。
- `match-map.pdf` 左侧显示简历 PDF 页面，右侧显示完整 JD 内容卡片，包括“工作内容”和“职位要求”。
- 工作内容和职位要求都会保留编号，例如“工作内容 1”“职位要求 3”。
- 每条 JD 内容最多连接 3 条最相关的简历证据；同一内容命中多段简历时会全部连上。
- 未匹配到的 JD 内容会灰显。
- 简历和 JD 内容之间留有横向空白，每个黄色框会直接用直线连到对应 JD 内容。
- PDF 末尾追加“岗位匹配改写建议”，不再单独输出 Word。
- 网页会展示匹配概览：哪些 JD 内容已匹配、哪些未匹配。
- 介绍语以“你好”开头，不设硬性字数上限，但要求简洁易读，并按岗位名称生成结尾，例如“对贵司影像产品经理方向很有兴趣，可尽快到岗，至少实习4个月，希望能看到我的简历，谢谢！”。
- 介绍语会内置候选人特色：产品、运动户外相关岗位可自然加入“10 年以上篮球运动经验、对运动户外产品感兴趣”；视频、内容、社媒相关岗位可自然加入“喜欢拍摄、剪辑视频和 vlog”。

## 限制

- v1 只支持可复制文字的 PDF；扫描件 PDF 会提示暂不支持。
- 改写建议按保守原则生成：只强化已有事实，不应新增无依据经历。

## 隐私

简历、岗位文本、浏览器导入内容和任务历史默认只保存在本机 `data/` 目录，该目录不会提交到 Git。使用在线模型时，简历和岗位文本会发送到你在页面中配置的模型 API，请按对应服务商的隐私政策使用。

## License

[MIT](LICENSE)
