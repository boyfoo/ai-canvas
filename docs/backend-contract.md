# 后端与宿主合同

[MySQL 云端画布](../README.md#mysql-云端画布) 通过同源 `/canvas-sync` 提供登录、项目与画布、版本记录、回收站、画板、文件登记和方舟生成任务。方舟请求由 Bun 服务执行。文件读写使用工作区配置的对象存储，MySQL 保存文件位置与引用关系。

本文记录保留的可选工具与尚未改造的业务服务接口。原生桥接已经移除，这些服务功能通过 HTTP 或宿主注入的异步方法接入。原生成任务队列和助手执行尚未全部改为浏览器直连；不要将测试接口数据用于生产执行。

## 已有业务 API

`src/services/api/request.ts` 统一解包 `{ code: 0, data, msg }`。失败继续抛出 `ApiError`，取消保留 `AbortError`。使用 Cookie 会话与 `credentials: include`，不再注入桌面启动 Token，也不修改全局 `fetch`。

主要依赖包括：

| 功能 | API 家族 | 必须保留的语义 |
| --- | --- | --- |
| 工作区登录 | `/canvas-sync/session` | 服务端读取 `users` 并校验密码哈希，登录成功后签发 JWT |
| 模型和对象存储设置 | `/canvas-sync/settings/models`、`/canvas-sync/settings/storage` | 按已登录账号读取和加密保存设置，保存时校验版本 |
| 方舟服务 | `/canvas-sync/ark/catalog`、`/canvas-sync/ark/check`、`/canvas-sync/ark/history` | 查询同账号已保存连接，使用服务端凭证 |
| 方舟生成 | `/canvas-sync/generation-tasks/*` | 提交、查询、取消、重试、取回、样片转正式和关联未知提交 |
| 画布 | `/canvas-sync/canvases/*`、`/canvas-sync/deleted-canvases` | 版本检查、历史恢复、回收站和增量保存 |
| 工作区文件 | `/canvas-sync/files/*`、存储提供者 | 预留、上传确认、删除引用校验和文件读取 |
| 工具资源 | `/resources/*` | 需要资源 ID 的工具登记对象存储地址，工具资源播放和读取按宿主合同执行 |
| 生成 | `/tasks/*`、`/ai/*`、自定义渠道中转 | 任务状态、取消、重试、协议差异和资源结果 |
| 文本事件 | `/tasks/:id/text-events` | SSE 游标递增、断线恢复、取消、正确响应类型 |
| 助手与技能 | `/assistant/*`、技能与市场相关接口 | 官方宿主执行、授权、流式响应和持久会话；前端没有另建模型循环 |
| 工作流与项目 | 工作流、项目、章节、分镜、剪辑与导出相关接口 | 实际参数、资源归属和写入确认 |
| 工具服务 | Eagle、转换、转写、深度任务与诊断相关接口 | 服务可用性、任务进度与真实错误 |

`api-call-inventory.json` 列出当前源码中的 HTTP、fetch 与 EventSource 调用位置。它是静态阅读地图，含动态表达式和非业务 fetch，不能代替完整服务端规范。`upstream-openapi.yaml` 是固定提交的上游参考快照；以实际客户端与服务端实现对照接入。

`POST /canvas-sync/session` 接收 `username` 和 `password`，返回 `user` 和 `access_token`。令牌保存在同一站点的浏览器 `localStorage`，后续向 `/canvas-sync` 请求时发送 `Authorization: Bearer <access_token>`。后端校验 HS256 签名、主体、签发来源、受众和七天有效期。JWT 签名与账号设置加密分别从 `CANVAS_SYSTEM_SECRET` 派生密钥。

设置接口的 `GET` 返回 `config_json` 和 `revision`，首次读取时分别为 `null` 和 `0`。`PUT` 提交配置 JSON 字符串 `config_json` 及读取到的 `base_revision`，保存成功后返回 `revision`。如果另一页面已保存，接口返回 `409`，页面可重新加载数据库中的设置。

模型设置的 `config_json` 保存 `channels` 和用户选好的默认模型。连接项包含 `id`、`name`、`provider_id`、`base_url` 和启用的型号 ID 列表 `models`，按需附 `enabled`、`api_format`、`api_key`、`secret_key`、`headers`。默认型号字段为 `image_model`、`video_model`、`text_model`、`audio_model`、`assistant_model`、`media_review_model`，取值形如 `channel_id::model_id`。前端从开发者维护的型号定义重建模型资料和分类列表。生成参数随画布节点保存。

读取模型设置时，方舟连接返回 `has_api_key`。保存同一连接和 API 地址时，省略 `api_key` 或传入空值表示沿用原密钥。其他方舟接口接收连接标识，由服务端按登录账号读取 Key。

提交方舟任务使用 `channel_id`、`model`、`mode`、`prompt`、`client_operation_id`，可附 `canvas_id`、`parameters`、`reference_images`、`reference_videos`、`reference_audios`。同账号、同操作标识和同一提交内容返回同一任务。任务 ID 是字符串，任务时间使用 UTC `YYYY-MM-DD HH:mm:ss`。媒体写入对象存储后，任务标记为就绪。恢复取回只处理已提交的任务结果。

已配置思考等级的方舟文本任务可传 `parameters.reasoning_effort`。DeepSeek V4.1 Flash 和经济版支持 `none`、`low`、`high`、`max`，默认 `high`。Kimi K3.1 Pro 和 GLM 5.3 Flash 支持 `low`、`high`、`max`，默认 `max`。`none` 表示关闭思考。服务端在任务入队前校验等级，并将有效值传给方舟 Chat Completions。

方舟已返回媒体地址、对象存储尚未保存正式结果时，任务查询可返回 `preview.images` 或 `preview.video`。图片项含 `output_index`（从 `0` 开始）和 `url`，可附 `width`、`height`。视频项含 `url`，可附 `duration_ms`。临时 HTTPS 地址只供当前画布预览。转存成功后仍通过 `result_json` 返回正式结果，画布继续播放当前可用的临时地址，下次打开时读取正式地址。

画布 API 使用 `project_title` 表示项目名称，使用 `canvas_title` 表示画布名称。`canvas_title` 为空时，前端显示画布序号。`PATCH` 使用 `base_revision` 校验当前画布版本，在事务内更新变更的节点、连线与时间线数据及其关联。画板通过独立接口读写。版本预览保留当时的名称，恢复历史时更新当前画布名称和内容。

`/canvas-sync` 中的正式实体 ID 是 JSON 正安全整数。`POST /canvas-sync/canvases` 省略 `project_id` 时创建项目，指定数字 `project_id` 时在现有项目下创建画布。返回的 `id` 和 `project_id` 由 MySQL 分配。画板通过 `POST /canvas-sync/canvases/{id}/drawings` 创建，后续按返回的数字 `id` 读写。

增量保存时，已存在的实体使用数字 ID，新节点、连线和剪辑片段使用请求内唯一的草稿字符串。连线端点、父节点等字段可以指向同一请求中创建的节点。服务端在事务内分配 ID、解析关联并保存，响应的 `id_maps.nodes`、`id_maps.connections`、`id_maps.clips` 各自记录本次从草稿字符串到正式数字 ID 的对应。浏览器保留本机草稿的引用，后续请求使用这些正式 ID。

`file_references` 按 `canvas_id`、`owner_type`、`owner_id` 和 `file_id` 识别引用。画布仓库校验连线端点和文件归属，在同一事务维护引用关系。文件删除前依据 `file_id` 查找引用。回收站中的画布及版本保留引用，画布永久删除后清理这些引用。

## 深度服务适配合同

下列 URL 都相对 `apiBaseURL`。原 Go 服务的桌面方法没有自动变成 HTTP 接口，后端需要实现这些合同，或者由宿主注入等效方法。

| HTTP | URL | 前端宿主方法 | 响应 data |
| --- | --- | --- | --- |
| GET | `/canvas-host/depth/status` | `getDepthStatus` | `{ status: "ready" 或 "unavailable", engine?, detail? }` |

深度状态只有真实就绪时才允许提交。浏览器不负责下载模型、安装 Python 或管理服务器磁盘目录。深度任务本身仍走已有生成／处理客户端，`ready` 只代表预检通过。

## 宿主注入

在 `src/main.tsx` 执行前设置，例如由自己的入口模块先配置再动态导入：

```ts
import type { CanvasHostServices } from "./src/services/canvas-host";

window.__CANVAS_CONFIG__ = {
    apiBaseURL: "/api",
};

const services: Partial<CanvasHostServices> = {
    // 在这里实现 getDepthStatus。
    // 每个方法必须返回真实结果并传递 options.signal，不要返回固定成功。
};
window.__CANVAS_SERVICES__ = services;
await import("./src/main");
```

没有覆盖的方法使用上表的默认 HTTP 适配。宿主服务在首次读取时固定，配置须在启动前完成。

## 存储与部署

- 在「设置 → 存储设置」配置存储提供者后即可上传。需要资源 ID 的可选宿主工具使用 `/resources/import` 按提供者 URL 登记输入，画布素材使用同一个对象地址。
- IndexedDB 用于浏览器草稿、画板文档及本地状态。图片和视频通过 URL 使用浏览器的 HTTP 缓存。画布保存状态由 `/canvas-sync` 的写入结果确认。
- 推荐同源 API。跨域服务必须正确配置 Cookie、CORS、媒体和 SSE；前端不会把 API Token 拼入 URL。
- 生产前端路由需要 SPA fallback，但 `/api` 不得回退成 HTML。文本 SSE 需要关闭该路径的代理缓冲；不要对全部 API 统一配置长超时。
- 未提供工具服务时，画布使用 MySQL 正常启动，需要单独部署的工具显示服务未配置。
- 原画布中的可选 Framefield 本地运行时客户端继续保留，单独由 `VITE_FRAMEFIELD_LOCAL_RUNTIME_ENDPOINT` 配置，默认 `http://127.0.0.1:17371`。它是独立服务协议，并非被移除的 Wails 桥；需要该能力时仍须部署对应服务。
