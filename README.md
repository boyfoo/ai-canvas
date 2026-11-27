[中文](README.md) · [English](README.en.md)

# Canvas

从 BeefTV 提取的独立画布前端工程，基于 React 19、TypeScript、Vite、Ant Design 和 Zustand。保留原画布渲染与交互实现，适合在此基础上继续开发。

上游固定为 `glanderness/BeefTV` 的 `b3b6e2e380cb13cead3b7eb0d9c479a0f7125fad`。许可与版权信息保留在 `LICENSE`、`NOTICE` 和 `THIRD_PARTY_NOTICES.md`。

## 保留范围

画布、全部内置节点、连线、分组、快捷键、撤销重做、导入导出、素材工具、生成参数、模型渠道、助手与技能、工作流、分镜、导演工作台、时间线、字幕、转写、媒体转换和它们的资源均保留。画布链接使用的素材、技能、扩展与项目画风等支持页面继续提供路由。

移出了桌面更新、Wails 绑定、系统目录迁移、全站产品侧栏与搜索、独立首页／创作／Agents／实验页面。没有复制 Go 后端、Node 助手宿主或 Python 处理工具。

## 运行

需要 Bun 1.3.11 或更新的兼容版本。**基础画布无需后端即可运行**：项目、节点、连线和素材保存在当前浏览器的 IndexedDB，支持编辑、刷新恢复与导入导出。

```sh
bun install --frozen-lockfile
bun run dev
```

默认地址为 `http://127.0.0.1:3000/canvas`。开发时启动的是 Vite 静态资源服务；最终构建产物是 `dist/` 静态文件，部署时让前端路由回退到 `index.html` 即可。基础画布不需要配置 `/api` 代理。

模型渠道和密钥保存在当前浏览器的本地存储中，模型目录和底层模型传输直接请求配置的服务商地址，不经过工作区后端。服务商必须支持浏览器 CORS。原来的生成任务队列、助手宿主、插件运行及深度处理仍依赖服务接口，尚未全部改成浏览器执行；基础画布启动与保存不会等待这些服务。

顶部导航统一使用「设置」入口，页面内分为「连接管理」「默认模型」「存储设置」，工作区存储提供者与深度服务位于「存储设置」。「默认模型」使用独立页面 `/settings?section=models`，负责选择应用默认使用哪个模型。「连接管理」统一采用左侧连接列表、右侧编辑区域，每个连接分为「连接信息」「模型管理」，新增与编辑均通过「保存／取消」提交草稿。模型管理列表提供生成验证、编辑和停用。手填模型需要选择与上游匹配的请求协议或系列，生成参数在画布节点中调整。

可在连接编辑区底部「保存」旁点击「检查连接」，无需先保存。连接参数用途通过字段旁的问号提示查看。火山方舟默认用 GET 读取视频任务列表，不创建生成任务；也可更换同一服务下的请求地址、方法和 JSON 请求体。检查会显示可读取的 HTTP 状态和响应摘要；浏览器无法读取响应时，需结合 Console / Network 区分 CORS、网络和 TLS 问题。POST 会真实调用指定接口，生成请求可能产生费用。连接检查、目录读取、生成验证分别展示，某个地址可访问不代表模型已开通。

新增一级服务商「火山方舟(视频版)」，与 OpenAI、Google Gemini、原「火山方舟」并列。选择后填写 API Key，点击「选择预置模型」勾选 Seedance 视频模型；也可填写 Model ID / Endpoint ID 并明确选择模型系列。预置列表只提供配置选项，实际可用性由账号开通情况决定。该提供商不请求 `/models`，原有提供商继续使用原来的模型读取流程。视频创建、查询、取消及画布结果保存由浏览器执行，不需要业务后端中转。其他服务商的完整生成链路仍按原实现执行。

在「设置 → 存储设置」选择并启用阿里云 OSS 或 S3 兼容对象存储后，工作区新增的文件、媒体处理产物和生成结果统一写入选定的存储。生成模型按接口要求引用文件地址或读取文件内容编码。现有媒体记录仍可从原位置读取，方舟新生成视频和尾帧保存成功后使用对象存储地址。

任务记录使用 `app_state` 中 `infinite-canvas:provider-tasks:user:<scope>:browser-task-*` 保存，不保存每任务密钥；刷新后按上游任务 ID 继续查询。提交结果不确定时不会自动重发，可在任务详情关联方舟控制台中的原任务 ID。关闭页面会暂停浏览器轮询，恢复页面后继续观察。生成及文件上传分别受服务商 CORS、账号权限和计费规则约束。

请求参数依据[视频生成 API](https://console.volcengine.com/ark/region:cn-beijing/docs/create-video-generation-task-api)实现。提供商层统一声明模型能力、参数显隐、固定值、联动及校验，设置页、画布和请求投影共用定义。画布继续使用原有生成控件，支持的扩展放在原弹层「更多参数」内；图片、视频和音频共用扩展入口。火山视频版补齐智能时长、帧数和回调，按系列及素材场景显示。生成方式只在当前节点选择，删除前端自动选择，纯音频输入并入参考生成；任务类型由提供商内部映射，不需要再去设置页指定。首尾帧直接显示两个图片位，复用素材选择器与图片存储，支持上传、更换、清空和交换；仅支持首帧的型号只显示首帧。缺素材时允许先选模式，节点直接提示补齐。请求只投影当前允许的参数。扩展方式与代码职责见[提供商生成参数说明](docs/provider-generation-parameters.md)。Seedance 2.5 的样片固定提交 480p；「样片转正式」移到已完成样片的任务详情，固定关联原任务并防止重复创建，不再把任务 ID 保存成模型默认值。

浏览器可选择和拖入本地文件、下载导出文件，并执行已有的浏览器媒体处理；运行 Python、本机命令及不受限制的磁盘目录操作需要另行接入本地工具服务。静态站点地址（协议、主机、端口）不同会使用不同的浏览器存储，迁移站点时应先导出项目。

```sh
bun run typecheck
bun run test
bun run build
bun run start
```

浏览器冒烟需要 Node.js 20+ 和已安装的 Google Chrome：先构建，再运行 `bun run test:browser`。测试仅提供静态构建文件，验证无后端启动、新建、节点改名与拖动、素材保存、刷新恢复、ZIP 导出，以及独立 CORS 模型服务的直连与配置保存；不调用真实模型。

构建默认包含全部高级媒体资源，无精简构建开关。`bun run start` 预览静态产物。只有使用可选工具服务时才需要 `VITE_CANVAS_BACKEND_URL`，开发代理地址用 `VITE_API_PROXY_TARGET` 配置（支持 `.env.local`）。

锁文件保留上游依赖版本与完整性校验值，将镜像下载地址归一到 npm 官方源；Vidstack 补丁继续通过 Bun 应用。

火山视频版统一使用「参考生成」接收纯文字或模型支持的参考素材，并将它放在模式菜单第一项；不再单列文生视频或音频生视频。Seedance 2.x 的其余模式为首帧／首尾帧、视频编辑和视频延长；1.0 按实际能力仅保留参考生成（纯文字）和首帧／首尾帧。

## 全局存储提供者

- 阿里云 OSS 填写 Bucket、地域 ID（例如 `cn-hangzhou`）、AccessKey ID 和 AccessKey Secret。使用 STS 临时凭证时同时填写 Security Token，过期后在设置中更新。默认向 Bucket 公网端点发起 OSS V4 签名请求。中国大陆部分新 OSS 用户需填写已绑定到 Bucket 的 HTTPS 写入域名根地址，并为该域名配置 HTTPS。[阿里云 OSS 域名绑定](https://www.alibabacloud.com/help/en/oss/user-guide/access-buckets-via-custom-domain-names) · [OSS V4 URL 签名](https://www.alibabacloud.com/help/en/oss/developer-reference/add-signatures-to-urls)
- S3 兼容对象存储填写包含存储桶的 HTTPS 写入地址，例如 `https://<account_id>.r2.cloudflarestorage.com/<bucket>`。R2 的区域为 `auto`。S3 写入端还需允许 `authorization`、`x-amz-date` 和 `x-amz-content-sha256` 请求头。[Cloudflare R2 跨域配置](https://developers.cloudflare.com/r2/buckets/cors/) · [S3 请求签名](https://docs.aws.amazon.com/AmazonS3/latest/developerguide/sig-v4-header-based-auth.html)
- 读取地址填写指向同一存储桶、独立于应用域名的稳定 HTTPS 地址。写入端须允许画布来源的 `PUT`、`DELETE` 和 `Content-Type`，读取端须允许跨域 `GET`，并允许模型服务读取。访问密钥限定到指定存储桶的对象写入与验证文件清理权限，保存在当前浏览器。持有读取链接的人可以读取相应文件。[阿里云 OSS 跨域配置](https://www.alibabacloud.com/help/en/oss/user-guide/configure-cross-origin-resource-sharing)
- 启用或修改启用中的配置时，先写入小文件、检查读取并删除验证文件，通过后才保存。启用后发生写入失败时，相应上传或结果保存会报告错误，可以重试。素材移除只清理应用内的引用，存储桶中的对象按存储侧策略管理。
- 新写入的媒体按桶根目录的前缀归类。图片写入 `img/`，视频写入 `video/`，音频写入 `audio/`。其他文件使用 `canvas/files/`。文件名使用浏览器本地时间、三位随机数和已知的文件后缀，例如 `img/20261127143005237.png`。同源页面共享已占用的名字，带业务键的上传重试复用已经分配的对象路径。已有对象继续使用原地址。
- 新厂商实现 `src/services/storage-provider.ts` 的 `StorageProvider` 接口，由该模块创建适配器。`upload` 接收工作区分配的对象键、文件、取消信号及可选进度回调，成功后返回稳定的 HTTPS 地址。`remove` 删除指定对象。阿里云 OSS 与 S3 适配器分别位于 `src/services/aliyun-oss-storage-provider.ts` 与 `src/services/s3-storage-provider.ts`。

## 二次开发入口

- `src/pages/canvas`：画布页面、交互与生成流程。
- `src/components/canvas`、`src/lib/canvas`、`src/stores/canvas`：组件、算法与状态。
- `src/router.tsx`、`src/layouts/canvas-layout.tsx`：独立入口及支持页面。
- `src/services/api`：现有业务 HTTP、资源和事件流客户端。
- `src/contracts/models/<接入组>/<型号>/config.json`：内置型号参数、能力及默认值。新增同协议的方舟预置型号可直接增加配置文件。详见[每模型配置](docs/provider-generation-parameters.md#每模型配置)。
- `src/services/canvas-host.ts`：原生桥接改造后的宿主服务合同。
- `src/lib/canvas-host-config.ts`：API 地址与资源存储策略。
- `docs/extraction-manifest.json`：移出文件记录。

宿主可以在 `main.tsx` 执行前注入 `window.__CANVAS_CONFIG__` 与 `window.__CANVAS_SERVICES__`。深度状态由 `/api/canvas-host/depth/status` 或注入适配器提供。接入方法见 [后端与宿主合同](docs/backend-contract.md)。

“本地工作区”表示浏览器内的单工作区，不等于桌面运行环境。默认使用浏览器素材存储；需要接入资源服务时，可通过显式资源存储配置切换。

测试和验证范围见 [抽离说明](docs/extraction.md)。
