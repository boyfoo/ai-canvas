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

模型连接、默认模型和密钥按账号加密保存在 MySQL。登录后浏览器在运行时读取设置，模型目录和底层模型请求仍直接访问配置的服务商地址。服务商必须支持浏览器 CORS。原来的生成任务队列、助手宿主、插件运行及深度处理仍依赖服务接口，尚未全部改成浏览器执行。

顶部导航统一使用「设置」入口，页面内分为「连接管理」「默认模型」「存储设置」，工作区存储提供者与深度服务位于「存储设置」。「默认模型」使用独立页面 `/settings?section=models`，负责选择应用默认使用哪个模型。「连接管理」统一采用左侧连接列表、右侧编辑区域，每个连接分为「连接信息」「模型管理」，新增与编辑均通过「保存／取消」提交草稿。模型管理列表提供生成验证、编辑和停用。手填模型需要选择与上游匹配的请求协议或系列，生成参数在画布节点中调整。

可在连接编辑区底部「保存」旁点击「检查连接」，无需先保存。连接参数用途通过字段旁的问号提示查看。火山方舟默认用 GET 读取视频任务列表，不创建生成任务；也可更换同一服务下的请求地址、方法和 JSON 请求体。检查会显示可读取的 HTTP 状态和响应摘要；浏览器无法读取响应时，需结合 Console / Network 区分 CORS、网络和 TLS 问题。POST 会真实调用指定接口，生成请求可能产生费用。连接检查、目录读取、生成验证分别展示，某个地址可访问不代表模型已开通。

新增一级服务商「火山方舟(视频版)」，与 OpenAI、Google Gemini、原「火山方舟」并列。选择后填写 API Key，点击「选择预置模型」勾选 Seedance 视频模型；也可填写 Model ID / Endpoint ID 并明确选择模型系列。预置列表只提供配置选项，实际可用性由账号开通情况决定。该提供商不请求 `/models`，原有提供商继续使用原来的模型读取流程。视频创建、查询、取消及画布结果保存由浏览器执行，不需要业务后端中转。其他服务商的完整生成链路仍按原实现执行。

在「设置 → 存储设置」配置阿里云 OSS 或 S3 兼容对象存储后即可上传。工作区新增的文件、媒体处理产物和生成文件统一写入所选存储。生成模型按接口要求引用文件地址或读取文件内容编码。

任务记录使用 `app_state` 中 `infinite-canvas:provider-tasks:user:<scope>:browser-task-*` 保存，不保存每任务密钥；刷新后按上游任务 ID 继续查询。提交结果不确定时不会自动重发，可在任务详情关联方舟控制台中的原任务 ID。关闭页面会暂停浏览器轮询，恢复页面后继续观察。生成及文件上传分别受服务商 CORS、账号权限和计费规则约束。

请求参数依据[视频生成 API](https://console.volcengine.com/ark/region:cn-beijing/docs/create-video-generation-task-api)实现。提供商层统一声明模型能力、参数显隐、固定值、联动及校验，设置页、画布和请求投影共用定义。画布继续使用原有生成控件，支持的扩展放在原弹层「更多参数」内；图片、视频和音频共用扩展入口。火山视频版补齐智能时长、帧数和回调，按系列及素材场景显示。生成方式只在当前节点选择，删除前端自动选择，纯音频输入并入参考生成；任务类型由提供商内部映射，不需要再去设置页指定。首尾帧直接显示两个图片位，复用素材选择器与图片存储，支持上传、更换、清空和交换；仅支持首帧的型号只显示首帧。缺素材时允许先选模式，节点直接提示补齐。请求只投影当前允许的参数。扩展方式与代码职责见[提供商生成参数说明](docs/provider-generation-parameters.md)。Seedance 2.5 的样片固定提交 480p；「样片转正式」移到已完成样片的任务详情，固定关联原任务并防止重复创建，不再把任务 ID 保存成模型默认值。

浏览器可选择和拖入本地文件、下载导出文件，并执行已有的浏览器媒体处理；运行 Python、本机命令及不受限制的磁盘目录操作需要另行接入本地工具服务。静态站点地址（协议、主机、端口）不同会使用不同的浏览器存储，迁移站点时应先导出项目。

构建包含全部高级媒体资源。工具服务的 API 地址通过 `VITE_CANVAS_BACKEND_URL` 配置，开发代理地址使用 `VITE_API_PROXY_TARGET`。

锁文件保留上游依赖版本与完整性校验值，将镜像下载地址归一到 npm 官方源；Vidstack 补丁继续通过 Bun 应用。

火山视频版统一使用「参考生成」接收纯文字或模型支持的参考素材，并将它放在模式菜单第一项；不再单列文生视频或音频生视频。Seedance 2.x 的其余模式为首帧／首尾帧、视频编辑和视频延长；1.0 按实际能力仅保留参考生成（纯文字）和首帧／首尾帧。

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
