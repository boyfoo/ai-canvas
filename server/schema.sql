CREATE TABLE IF NOT EXISTS users (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '账号 ID，工作区所有权标识',
    username VARCHAR(191) NOT NULL DEFAULT '' COMMENT '登录用户名',
    password_hash VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT 'Argon2id 密码哈希',
    created_at DATETIME NOT NULL DEFAULT (UTC_TIMESTAMP()) COMMENT '账号创建时间，UTC',
    PRIMARY KEY (id),
    UNIQUE KEY users_username (username)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COMMENT='工作区登录账号';

CREATE TABLE IF NOT EXISTS user_settings (
    user_id BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '所属账号 ID',
    setting_key TINYINT UNSIGNED NOT NULL DEFAULT 1 COMMENT '设置类型，1 模型，2 存储',
    revision BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '设置版本，用于避免覆盖较新的配置',
    config_ciphertext MEDIUMBLOB NOT NULL DEFAULT ('') COMMENT '账号配置的加密内容，包含随机数与认证标签',
    PRIMARY KEY (user_id, setting_key),
    CHECK (setting_key IN (1, 2))
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COMMENT='账号的模型与存储设置';

CREATE TABLE IF NOT EXISTS projects (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '项目 ID，全局唯一',
    user_id BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '项目所属账号 ID',
    title VARCHAR(255) NOT NULL DEFAULT '' COMMENT '项目名称，供同项目下所有画布共用',
    created_at DATETIME NOT NULL DEFAULT (UTC_TIMESTAMP()) COMMENT '项目创建时间，UTC',
    updated_at DATETIME NOT NULL DEFAULT (UTC_TIMESTAMP()) COMMENT '项目资料更新时间，UTC',
    PRIMARY KEY (id),
    KEY projects_user (user_id, id)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COMMENT='工作区项目';

CREATE TABLE IF NOT EXISTS canvases (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '画布 ID，全局唯一',
    user_id BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '所属账号 ID，用于账号画布列表和读写权限校验',
    project_id BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '所属项目 ID，用于读取共享项目名称',
    canvas_title VARCHAR(255) NOT NULL DEFAULT '' COMMENT '画布自定义名称，空字符串表示使用默认的画布序号',
    revision BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '当前画布版本，用于增量保存时检测并发修改',
    settings_json JSON NOT NULL COMMENT '画布外观、会话与导演场景等编辑器设置',
    created_at DATETIME NOT NULL DEFAULT (UTC_TIMESTAMP()) COMMENT '画布创建时间，UTC',
    updated_at DATETIME NOT NULL DEFAULT (UTC_TIMESTAMP()) COMMENT '画布更新时间，UTC',
    deleted_at DATETIME DEFAULT NULL COMMENT '移入回收站的时间，空值代表未删除，UTC',
    PRIMARY KEY (id),
    KEY canvases_user_recency (user_id, deleted_at, updated_at, id),
    KEY canvases_user_trash (user_id, deleted_at, id),
    KEY canvases_project (user_id, project_id, deleted_at, updated_at, id)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COMMENT='画布与当前保存版本';

CREATE TABLE IF NOT EXISTS canvas_nodes (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '节点 ID，全局唯一',
    canvas_id BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '所属画布 ID',
    type VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '节点类型标识，由画布节点注册表维护',
    title TEXT NOT NULL COMMENT '节点显示名称',
    x DOUBLE NOT NULL DEFAULT 0 COMMENT '节点在画布上的横坐标',
    y DOUBLE NOT NULL DEFAULT 0 COMMENT '节点在画布上的纵坐标',
    width DOUBLE NOT NULL DEFAULT 0 COMMENT '节点在画布上的宽度',
    height DOUBLE NOT NULL DEFAULT 0 COMMENT '节点在画布上的高度',
    sort_order INT UNSIGNED NOT NULL DEFAULT 0 COMMENT '节点顺序，用于还原编辑器中的排列',
    parent_node_id BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '父组节点 ID，0 表示无父组',
    version_owner_node_id BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '归属的版本组节点 ID，0 表示不属于版本组',
    data_json JSON NOT NULL COMMENT '按节点类型保存的内容和扩展数据',
    PRIMARY KEY (id),
    KEY canvas_nodes_order (canvas_id, sort_order, id),
    KEY canvas_nodes_parent (canvas_id, parent_node_id),
    KEY canvas_nodes_type (canvas_id, type),
    KEY canvas_nodes_version_owner (canvas_id, version_owner_node_id)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COMMENT='画布节点及布局';

CREATE TABLE IF NOT EXISTS canvas_connections (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '连线 ID，全局唯一',
    canvas_id BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '所属画布 ID',
    from_node_id BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '连线起点节点 ID',
    to_node_id BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '连线终点节点 ID',
    from_handle_id VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '起点端口 ID，空字符串表示默认端口',
    to_handle_id VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '终点端口 ID，空字符串表示默认端口',
    sort_order INT UNSIGNED NOT NULL DEFAULT 0 COMMENT '连线绘制顺序',
    data_json JSON NOT NULL COMMENT '连线的显示属性和扩展数据',
    PRIMARY KEY (id),
    UNIQUE KEY canvas_connections_endpoints (canvas_id, from_node_id, to_node_id, from_handle_id, to_handle_id),
    KEY canvas_connections_inbound (canvas_id, to_node_id),
    KEY canvas_connections_order (canvas_id, sort_order, id)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COMMENT='画布节点间的连线';

CREATE TABLE IF NOT EXISTS canvas_drawings (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '画板 ID，全局唯一',
    canvas_id BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '所属画布 ID',
    revision BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '画板版本，用于检测并发保存',
    engine VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'excalidraw' COMMENT '画板使用的绘图引擎',
    document_json JSON NOT NULL COMMENT '画板图形、素材地址与预览元数据',
    updated_at DATETIME NOT NULL DEFAULT (UTC_TIMESTAMP()) COMMENT '画板更新时间，UTC',
    deleted_at DATETIME DEFAULT NULL COMMENT '画板删除时间，空值代表仍有效，UTC',
    PRIMARY KEY (id),
    KEY canvas_drawings_canvas (canvas_id, id)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COMMENT='画布中的可编辑画板';

CREATE TABLE IF NOT EXISTS canvas_timelines (
    canvas_id BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '所属画布 ID，每张画布最多一条时间线',
    settings_json JSON NOT NULL COMMENT '时间线轨道清单、画幅和编辑设置',
    PRIMARY KEY (canvas_id)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COMMENT='画布时间线的设置与轨道';

CREATE TABLE IF NOT EXISTS canvas_timeline_clips (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '剪辑片段 ID，全局唯一',
    canvas_id BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '时间线所属画布 ID',
    track_id VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '片段所在轨道 ID',
    start_ms BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '片段在时间线上的开始位置，毫秒',
    duration_ms BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '片段在时间线上的时长，毫秒',
    sort_order INT UNSIGNED NOT NULL DEFAULT 0 COMMENT '片段在编辑器中的顺序',
    data_json JSON NOT NULL COMMENT '片段的素材、裁剪、字幕及其他编辑参数',
    PRIMARY KEY (id),
    KEY canvas_timeline_clips_order (canvas_id, sort_order, id),
    KEY canvas_timeline_clips_track (canvas_id, track_id, start_ms, id)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COMMENT='时间线剪辑片段';

CREATE TABLE IF NOT EXISTS canvas_revisions (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '版本快照 ID，全局唯一',
    canvas_id BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '所属画布 ID',
    revision BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '快照所对应的画布版本',
    title VARCHAR(255) NOT NULL DEFAULT '' COMMENT '快照创建时的显示名称，用于历史列表',
    node_count INT UNSIGNED NOT NULL DEFAULT 0 COMMENT '快照节点数量，用于历史列表摘要',
    connection_count INT UNSIGNED NOT NULL DEFAULT 0 COMMENT '快照连线数量，用于历史列表摘要',
    payload_bytes BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '写入快照时的 JSON 大小，单位为字节',
    reason TINYINT UNSIGNED NOT NULL DEFAULT 1 COMMENT '创建原因，1 手动保存，2 恢复前备份',
    content_updated_at DATETIME NOT NULL COMMENT '创建快照时画布的内容更新时间，UTC',
    snapshot_json JSON NOT NULL COMMENT '用于预览与恢复的画布、时间线和画板快照',
    created_at DATETIME NOT NULL DEFAULT (UTC_TIMESTAMP()) COMMENT '版本快照创建时间，UTC',
    PRIMARY KEY (id),
    KEY canvas_revisions_order (canvas_id, revision, created_at, reason, id),
    CHECK (reason IN (1, 2))
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COMMENT='可恢复的画布历史版本';

CREATE TABLE IF NOT EXISTS files (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '文件 ID，全局唯一',
    user_id BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '文件所属账号 ID，用于归属校验',
    object_key VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '全局唯一的对象存储目录及文件名',
    public_url VARCHAR(1536) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '对象的稳定 HTTPS 读取地址',
    upload_id VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '上传幂等标识，同次重试复用预留对象',
    kind TINYINT UNSIGNED NOT NULL DEFAULT 4 COMMENT '文件种类，1 图片，2 视频，3 音频，4 其他',
    mime_type VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'application/octet-stream' COMMENT '文件的 MIME 类型',
    size_bytes BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '文件大小，单位为字节',
    status TINYINT UNSIGNED NOT NULL DEFAULT 1 COMMENT '文件状态，1 待上传，2 可用，3 删除中，4 已删除',
    created_at DATETIME NOT NULL DEFAULT (UTC_TIMESTAMP()) COMMENT '上传预留时间，UTC',
    updated_at DATETIME NOT NULL DEFAULT (UTC_TIMESTAMP()) COMMENT '文件状态最近更新时间，UTC',
    PRIMARY KEY (id),
    UNIQUE KEY files_object_key (object_key),
    UNIQUE KEY files_user_upload (user_id, upload_id),
    UNIQUE KEY files_public_url (public_url),
    CHECK (kind IN (1, 2, 3, 4)),
    CHECK (status IN (1, 2, 3, 4))
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COMMENT='对象存储文件登记';

CREATE TABLE IF NOT EXISTS file_references (
    canvas_id BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '引用所在画布 ID，用于查询和清理整张画布的引用',
    owner_type TINYINT UNSIGNED NOT NULL DEFAULT 1 COMMENT '引用来源，1 画布，2 节点，3 连线，4 画板，5 时间线，6 剪辑片段，7 历史版本',
    owner_id BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '引用来源记录的 ID，画布和时间线使用画布 ID',
    file_id BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '被引用的文件 ID，用于文件删除保护',
    PRIMARY KEY (canvas_id, owner_type, owner_id, file_id),
    KEY file_references_file (file_id),
    CHECK (owner_type IN (1, 2, 3, 4, 5, 6, 7))
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COMMENT='画布和历史版本使用的文件关系';

CREATE TABLE IF NOT EXISTS generation_tasks (
    id VARCHAR(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '生成任务 ID，由工作区服务分配',
    user_id BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '任务所属账号 ID',
    canvas_id BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '关联画布 ID，0 表示独立验证或其他非画布任务',
    channel_id VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '调用的账号模型连接 ID',
    model VARCHAR(191) NOT NULL DEFAULT '' COMMENT '调用的模型 ID 或接入点 ID',
    mode TINYINT UNSIGNED NOT NULL DEFAULT 1 COMMENT '生成类型，1 文本，2 图片，3 视频',
    stage TINYINT UNSIGNED NOT NULL DEFAULT 1 COMMENT '任务阶段，1 待提交，2 提交中，3 提交待确认，4 方舟排队，5 正在生成，6 保存结果，7 已完成，8 生成失败，9 已取消，10 保存结果失败，11 查询失败',
    operation VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '用户选择的生成方式',
    client_operation_id VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '客户端幂等提交标识',
    client_context JSON DEFAULT NULL COMMENT '任务发起位置和批次等画布显示信息',
    retry_of VARCHAR(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '重新生成或样片转正式所对应的原任务 ID',
    attempt_group_id VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '同一生成操作的多次尝试分组标识',
    attempts INT UNSIGNED NOT NULL DEFAULT 1 COMMENT '同一组任务中的生成次数',
    provider_base_url VARCHAR(512) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '任务提交使用的方舟服务地址，用于防止连接改址后误关联',
    provider_model_family VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '提交时使用的 Seedance 系列，用于核对自定义接入点的关联回执',
    provider_request_id VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '方舟确认返回的任务 ID',
    prompt TEXT DEFAULT NULL COMMENT '用户生成提示词',
    request_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '提交快照摘要，用于拒绝同一操作标识的不同请求',
    request_json JSON DEFAULT NULL COMMENT '生成参数和参考素材快照，用于后台执行及重新生成',
    submitted_parameters JSON DEFAULT NULL COMMENT '实际投递的模型参数，不含提示词和参考文件内容',
    generated_output JSON DEFAULT NULL COMMENT '待登记的方舟原始产物，仅在取回前暂存',
    text_draft MEDIUMTEXT DEFAULT NULL COMMENT '流式任务中正在生成或中断时保留的文本草稿',
    result_json JSON DEFAULT NULL COMMENT '已登记的文本或媒体生成结果',
    error_code VARCHAR(127) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '供前端识别的任务错误码',
    error_message TEXT DEFAULT NULL COMMENT '任务错误原因或提交待确认提示',
    cancel_requested_at DATETIME DEFAULT NULL COMMENT '发起取消的时间，UTC',
    cancel_state TINYINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '取消状态，0 未请求，1 排队处理，2 已确认，3 方舟未确认',
    next_run_at DATETIME DEFAULT NULL COMMENT '下次后台推进时间，终态为空，UTC',
    lease_token CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '本轮执行认领标识',
    lease_until DATETIME DEFAULT NULL COMMENT '本轮执行认领过期时间，UTC',
    started_at DATETIME DEFAULT NULL COMMENT '生成执行开始时间，UTC',
    completed_at DATETIME DEFAULT NULL COMMENT '任务进入终态的时间，UTC',
    created_at DATETIME NOT NULL DEFAULT (UTC_TIMESTAMP()) COMMENT '任务创建时间，UTC',
    updated_at DATETIME NOT NULL DEFAULT (UTC_TIMESTAMP()) COMMENT '任务状态更新时间，UTC',
    deleted_at DATETIME DEFAULT NULL COMMENT '用户删除任务的时间，保留幂等标识，UTC',
    PRIMARY KEY (id),
    UNIQUE KEY generation_tasks_operation (user_id, client_operation_id),
    KEY generation_tasks_canvas (user_id, canvas_id, created_at, id),
    KEY generation_tasks_account (user_id, created_at, id),
    KEY generation_tasks_provider (user_id, channel_id, provider_request_id),
    KEY generation_tasks_parent (user_id, retry_of),
    KEY generation_tasks_worker (next_run_at, lease_until),
    CHECK (mode IN (1, 2, 3)),
    CHECK (stage BETWEEN 1 AND 11),
    CHECK (cancel_state BETWEEN 0 AND 3)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COMMENT='方舟生成业务任务及提交和取回状态';
