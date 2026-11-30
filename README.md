[中文](README.md) · [English](README.en.md)

# Canvas

从 BeefTV 提取的独立画布前端工程，基于 React 19、TypeScript、Vite、Ant Design 和 Zustand。保留原画布渲染与交互实现，适合在此基础上继续开发。

上游固定为 `glanderness/BeefTV` 的 `b3b6e2e380cb13cead3b7eb0d9c479a0f7125fad`。许可与版权信息保留在 `LICENSE`、`NOTICE` 和 `THIRD_PARTY_NOTICES.md`。

## 保留范围

画布、全部内置节点、连线、分组、快捷键、撤销重做、导入导出、素材工具、生成参数、模型渠道、助手与技能、工作流、分镜、导演工作台、时间线、字幕、转写、媒体转换和它们的资源均保留。画布链接使用的素材、技能、扩展与项目画风等支持页面继续提供路由。

移出了桌面更新、Wails 绑定、系统目录迁移、全站产品侧栏与搜索、独立首页／创作／Agents／实验页面。没有复制 Go 后端、Node 助手宿主或 Python 处理工具。

## 运行

使用 Bun、MySQL 和 OSS 或 S3 兼容对象存储。按 [.env.example](.env.example) 配置 MySQL 连接地址、系统密钥和网页来源。首次部署使用空的 MySQL 8.0 数据库。

```sh
bun install --frozen-lockfile
bun run db:init
bun run user:create
```

`user:create` 提示输入当前部署的工作区账号和密码，将用户名和 Argon2id 密码哈希写入 MySQL `users` 表。然后使用该账号登录网页。

开发时运行 `bun run dev`，它会同时启动画布后端和 Vite。访问 `http://127.0.0.1:3000/canvas` 登录。生产环境执行 `bun run build` 和 `bun run start`，由 Bun 同源托管网页和 `/canvas-sync`。对外部署需配置 HTTPS，`CANVAS_SYNC_ORIGIN` 填浏览器实际访问的来源地址。

模型连接、默认模型和密钥按账号加密保存在 MySQL。火山方舟连接保存后，浏览器只读取是否已配置 API Key。Bun 后端读取方舟凭证，执行目录、连接检查、模型生成和云端任务历史查询。其它提供者按其配置使用浏览器直连或宿主服务。

顶部导航统一使用「设置」入口，页面内分为「连接管理」「默认模型」「存储设置」，工作区存储提供者与深度服务位于「存储设置」。「默认模型」使用独立页面 `/settings?section=models`，负责选择应用默认使用哪个模型。「连接管理」统一采用左侧连接列表、右侧编辑区域，每个连接分为「连接信息」「模型管理」，新增与编辑均通过「保存／取消」提交草稿。模型管理列表提供生成验证、编辑和停用。手填模型需要选择与上游匹配的请求协议或系列，生成参数在画布节点中调整。

「火山方舟」支持文本、图片和 Seedance 视频。选择北京区域的官方常规 API 或 Agent Plan 视觉 API，填写对应 Key 后保存。常规 API 可以刷新模型目录、勾选预置 Seedance 或手填 Model ID / Endpoint ID。手填 Seedance 时需选对应型号系列。预置列表中的实际可用型号由账号权限决定。旧视频版连接需在统一入口重新配置。

保存后的方舟连接可在编辑区底部点击「检查连接」。后端以只读请求检查方舟任务列表。「生成验证」会真实提交任务，费用按方舟账号计费。

在「设置 → 存储设置」配置阿里云 OSS 或 S3 兼容对象存储后即可上传。工作区新增的文件、媒体处理产物和生成文件统一写入所选存储。生成模型按接口要求引用文件地址或读取文件内容编码。

方舟任务保存在 MySQL `generation_tasks`。已采用数字主键的数据库在启动新服务前可执行 `bun run db:init` 创建生成任务表。更早的字符串主键数据库按下文的数据库约定使用空库并导入项目。关闭页面后，后端继续查询上游和保存产物。提交结果不确定的视频任务可在任务详情关联方舟控制台中的原任务 ID。生成结果取回和样片转正式均从任务详情操作。

方舟返回图片或视频地址后，画布先显示临时预览，后端同时转存到工作区对象存储。正式结果保存后，当前画布继续使用已显示的可用地址，再次打开时加载正式文件。

设置页、画布和后端请求共用 Seedance 型号规则。支持的扩展参数在节点的「更多参数」显示，包括按型号适用的智能时长、帧数和回调。生成模式在节点选择。首尾帧各有图片位，可从已有素材选择、上传、更换、清空和交换。仅支持首帧的型号显示一个图片位。Seedance 2.5 样片以 480p 提交，样片转正式关联原任务并防止重复创建。 [方舟视频生成 API](https://console.volcengine.com/ark/region:cn-beijing/docs/create-video-generation-task-api) · [提供商生成参数说明](docs/provider-generation-parameters.md)

浏览器可选择和拖入本地文件、下载导出文件，并执行已有的浏览器媒体处理；运行 Python、本机命令及不受限制的磁盘目录操作需要另行接入本地工具服务。静态站点地址（协议、主机、端口）不同会使用不同的浏览器存储，迁移站点时应先导出项目。

构建包含全部高级媒体资源。工具服务的 API 地址通过 `VITE_CANVAS_BACKEND_URL` 配置，开发代理地址使用 `VITE_API_PROXY_TARGET`。

锁文件保留上游依赖版本与完整性校验值，将镜像下载地址归一到 npm 官方源；Vidstack 补丁继续通过 Bun 应用。

Seedance 的「参考生成」接收纯文字或型号支持的参考素材。Seedance 2.x 按型号提供首帧／首尾帧、编辑和延长，2.5 还提供方舟服务端「自动判断」。

## 全局存储提供者

- 阿里云 OSS 填写 Bucket、地域 ID（例如 `cn-hangzhou`）、AccessKey ID 和 AccessKey Secret。使用 STS 临时凭证时同时填写 Security Token，过期后在设置中更新。默认向 Bucket 公网端点发起 OSS V4 签名请求。中国大陆部分新 OSS 用户需填写已绑定到 Bucket 的 HTTPS 写入域名根地址，并为该域名配置 HTTPS。[阿里云 OSS 域名绑定](https://www.alibabacloud.com/help/en/oss/user-guide/access-buckets-via-custom-domain-names) · [OSS V4 URL 签名](https://www.alibabacloud.com/help/en/oss/developer-reference/add-signatures-to-urls)
- S3 兼容对象存储填写包含存储桶的 HTTPS 写入地址，例如 `https://<account_id>.r2.cloudflarestorage.com/<bucket>`。R2 的区域为 `auto`。S3 写入端还需允许 `authorization`、`x-amz-date` 和 `x-amz-content-sha256` 请求头。[Cloudflare R2 跨域配置](https://developers.cloudflare.com/r2/buckets/cors/) · [S3 请求签名](https://docs.aws.amazon.com/AmazonS3/latest/developerguide/sig-v4-header-based-auth.html)
- 读取地址填写指向同一存储桶、独立于应用域名的稳定 HTTPS 地址。写入端须允许画布来源的 `PUT`、`DELETE` 和 `Content-Type`，读取端须允许跨域 `GET`，并允许模型服务读取。存储访问密钥按账号加密保存在 MySQL。持有读取链接的人可以读取相应文件。[阿里云 OSS 跨域配置](https://www.alibabacloud.com/help/en/oss/user-guide/configure-cross-origin-resource-sharing)
- 保存新的存储配置时，先写入小文件、检查读取并删除验证文件。文件上传成功后由 MySQL 确认登记。删除文件时检查画布和历史版本的引用。
- 新写入的媒体按桶根目录的前缀归类。图片写入 `img/`，视频写入 `video/`，音频写入 `audio/`。其他文件使用 `canvas/files/`。文件名使用浏览器本地时间、三位随机数和已知的文件后缀，例如 `img/20261127143005237.png`。同源页面共享已占用的名字，带业务键的上传重试复用已经分配的对象路径。已有对象继续使用原地址。
- 新厂商实现 `src/services/storage-provider.ts` 的 `StorageProvider` 接口，由该模块创建适配器。`upload` 接收工作区分配的对象键、文件、取消信号及可选进度回调，成功后返回稳定的 HTTPS 地址。`remove` 删除指定对象。阿里云 OSS 与 S3 适配器分别位于 `src/services/aliyun-oss-storage-provider.ts` 与 `src/services/s3-storage-provider.ts`。

## MySQL 云端画布

MySQL 保存项目、画布、节点、连线、画板、时间线、版本及文件引用。浏览器保留编辑草稿，收到服务端确认后显示已保存。手动保存会创建可恢复的版本记录。

空库通过 `bun run db:init` 执行 [初始建表 SQL](server/schema.sql)。项目名称保存在 `projects.title`，单张画布名称保存在 `canvases.canvas_title`。清除回收站画布时，后端会在同一事务中清理它的节点、连线、画板、时间线、版本及文件引用。仍有引用的文件不能删除。

账号、项目、画布、节点、连线、画板、剪辑片段、历史版本和文件使用 MySQL 自增主键。浏览器草稿可以先建立节点和连线，保存时由服务端分配正式 ID 并解析关联。使用旧版字符串主键的部署需新建空库，再运行 `bun run db:init` 和 `bun run user:create`，随后重新登录。

同一个账号登录后可使用已保存的画布、模型和存储设置。素材文件通过已登记的 HTTPS 地址读取。素材库的标签和分组继续由当前浏览器维护。备份和还原数据库时同时保留 `CANVAS_SYSTEM_SECRET`，服务端用它派生 JWT 签名密钥和账号设置的加密密钥。

## 二次开发入口

- `src/pages/canvas`：画布页面、交互与生成流程。
- `src/components/canvas`、`src/lib/canvas`、`src/stores/canvas`：组件、算法与状态。
- `src/router.tsx`、`src/layouts/canvas-layout.tsx`：独立入口及支持页面。
- `src/services/api`：现有业务 HTTP、资源和事件流客户端。
- `src/contracts/models/<接入组>/<型号>/config.json`：内置型号参数、能力及默认值。新增同协议的方舟预置型号可直接增加配置文件。详见[每模型配置](docs/provider-generation-parameters.md#每模型配置)。
- `src/services/canvas-host.ts`：原生桥接改造后的宿主服务合同。
- `src/lib/canvas-host-config.ts`：可选工具服务的 API 地址。
- `docs/extraction-manifest.json`：移出文件记录。

宿主可以在 `main.tsx` 执行前注入 `window.__CANVAS_CONFIG__` 与 `window.__CANVAS_SERVICES__`。深度状态由 `/api/canvas-host/depth/status` 或注入适配器提供。接入方法见 [后端与宿主合同](docs/backend-contract.md)。

测试和验证范围见 [抽离说明](docs/extraction.md)。
