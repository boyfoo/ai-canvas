CREATE TABLE IF NOT EXISTS users (
    id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '账号 UUID，工作区所有权标识',
    username VARCHAR(191) NOT NULL DEFAULT '' COMMENT '登录用户名',
    password_hash VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT 'Argon2id 密码哈希',
    created_at DATETIME NOT NULL DEFAULT (UTC_TIMESTAMP()) COMMENT '账号创建时间，UTC',
    PRIMARY KEY (id),
    UNIQUE KEY users_username (username)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COMMENT='工作区登录账号';

CREATE TABLE IF NOT EXISTS user_settings (
    user_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '所属账号 ID',
    setting_key TINYINT UNSIGNED NOT NULL DEFAULT 1 COMMENT '设置类型，1 模型，2 存储',
    revision BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '设置版本，用于避免覆盖较新的配置',
    config_ciphertext MEDIUMBLOB NOT NULL DEFAULT ('') COMMENT '账号配置的加密内容，包含随机数与认证标签',
    PRIMARY KEY (user_id, setting_key),
    CHECK (setting_key IN (1, 2))
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COMMENT='账号的模型与存储设置';

CREATE TABLE IF NOT EXISTS projects (
    user_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '项目所属账号 ID',
    id VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '项目 ID，同账号内唯一',
    title VARCHAR(255) NOT NULL DEFAULT '' COMMENT '项目名称，供同项目下所有画布共用',
    created_at DATETIME NOT NULL DEFAULT (UTC_TIMESTAMP()) COMMENT '项目创建时间，UTC',
    updated_at DATETIME NOT NULL DEFAULT (UTC_TIMESTAMP()) COMMENT '项目资料更新时间，UTC',
    PRIMARY KEY (user_id, id)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COMMENT='工作区项目';

CREATE TABLE IF NOT EXISTS canvases (
    id VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '画布 ID，全局唯一',
    user_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '所属账号 ID，用于账号画布列表和读写权限校验',
    project_id VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '所属项目 ID，与账号 ID 一起定位项目',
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
    canvas_id VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '所属画布 ID',
    id VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '节点 ID，同画布内唯一',
    type VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '节点类型标识，由画布节点注册表维护',
    title TEXT NOT NULL COMMENT '节点显示名称',
    x DOUBLE NOT NULL DEFAULT 0 COMMENT '节点在画布上的横坐标',
    y DOUBLE NOT NULL DEFAULT 0 COMMENT '节点在画布上的纵坐标',
    width DOUBLE NOT NULL DEFAULT 0 COMMENT '节点在画布上的宽度',
    height DOUBLE NOT NULL DEFAULT 0 COMMENT '节点在画布上的高度',
    sort_order INT UNSIGNED NOT NULL DEFAULT 0 COMMENT '节点顺序，用于还原编辑器中的排列',
    parent_node_id VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '父组节点 ID，空字符串表示无父组',
    version_owner_node_id VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '归属的版本组节点 ID，空字符串表示不属于版本组',
    data_json JSON NOT NULL COMMENT '按节点类型保存的内容和扩展数据',
    PRIMARY KEY (canvas_id, id),
    KEY canvas_nodes_order (canvas_id, sort_order, id),
    KEY canvas_nodes_parent (canvas_id, parent_node_id),
    KEY canvas_nodes_type (canvas_id, type),
    KEY canvas_nodes_version_owner (canvas_id, version_owner_node_id)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COMMENT='画布节点及布局';

CREATE TABLE IF NOT EXISTS canvas_connections (
    canvas_id VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '所属画布 ID',
    id VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '连线 ID，同画布内唯一',
    from_node_id VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '连线起点节点 ID',
    to_node_id VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '连线终点节点 ID',
    from_handle_id VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '起点端口 ID，空字符串表示默认端口',
    to_handle_id VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '终点端口 ID，空字符串表示默认端口',
    sort_order INT UNSIGNED NOT NULL DEFAULT 0 COMMENT '连线绘制顺序',
    data_json JSON NOT NULL COMMENT '连线的显示属性和扩展数据',
    PRIMARY KEY (canvas_id, id),
    UNIQUE KEY canvas_connections_endpoints (canvas_id, from_node_id, to_node_id, from_handle_id, to_handle_id),
    KEY canvas_connections_inbound (canvas_id, to_node_id),
    KEY canvas_connections_order (canvas_id, sort_order, id)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COMMENT='画布节点间的连线';

CREATE TABLE IF NOT EXISTS canvas_drawings (
    canvas_id VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '所属画布 ID',
    id VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '画板 ID，同画布内唯一',
    revision BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '画板版本，用于检测并发保存',
    engine VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'excalidraw' COMMENT '画板使用的绘图引擎',
    document_json JSON NOT NULL COMMENT '画板图形、素材地址与预览元数据',
    updated_at DATETIME NOT NULL DEFAULT (UTC_TIMESTAMP()) COMMENT '画板更新时间，UTC',
    deleted_at DATETIME DEFAULT NULL COMMENT '画板删除时间，空值代表仍有效，UTC',
    PRIMARY KEY (canvas_id, id)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COMMENT='画布中的可编辑画板';

CREATE TABLE IF NOT EXISTS canvas_timelines (
    canvas_id VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '所属画布 ID，每张画布最多一条时间线',
    settings_json JSON NOT NULL COMMENT '时间线轨道清单、画幅和编辑设置',
    PRIMARY KEY (canvas_id)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COMMENT='画布时间线的设置与轨道';

CREATE TABLE IF NOT EXISTS canvas_timeline_clips (
    canvas_id VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '时间线所属画布 ID',
    id VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '剪辑片段 ID，同画布内唯一',
    track_id VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '片段所在轨道 ID',
    start_ms BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '片段在时间线上的开始位置，毫秒',
    duration_ms BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '片段在时间线上的时长，毫秒',
    sort_order INT UNSIGNED NOT NULL DEFAULT 0 COMMENT '片段在编辑器中的顺序',
    data_json JSON NOT NULL COMMENT '片段的素材、裁剪、字幕及其他编辑参数',
    PRIMARY KEY (canvas_id, id),
    KEY canvas_timeline_clips_order (canvas_id, sort_order, id),
    KEY canvas_timeline_clips_track (canvas_id, track_id, start_ms, id)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COMMENT='时间线剪辑片段';

CREATE TABLE IF NOT EXISTS canvas_revisions (
    canvas_id VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '所属画布 ID',
    id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '版本快照 UUID',
    revision BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '快照所对应的画布版本',
    title VARCHAR(255) NOT NULL DEFAULT '' COMMENT '快照创建时的显示名称，用于历史列表',
    node_count INT UNSIGNED NOT NULL DEFAULT 0 COMMENT '快照节点数量，用于历史列表摘要',
    connection_count INT UNSIGNED NOT NULL DEFAULT 0 COMMENT '快照连线数量，用于历史列表摘要',
    payload_bytes BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '写入快照时的 JSON 大小，单位为字节',
    reason TINYINT UNSIGNED NOT NULL DEFAULT 1 COMMENT '创建原因，1 手动保存，2 恢复前备份',
    content_updated_at DATETIME NOT NULL COMMENT '创建快照时画布的内容更新时间，UTC',
    snapshot_json JSON NOT NULL COMMENT '用于预览与恢复的画布、时间线和画板快照',
    created_at DATETIME NOT NULL DEFAULT (UTC_TIMESTAMP()) COMMENT '版本快照创建时间，UTC',
    PRIMARY KEY (canvas_id, id),
    KEY canvas_revisions_order (canvas_id, revision, created_at, reason, id),
    CHECK (reason IN (1, 2))
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COMMENT='可恢复的画布历史版本';

CREATE TABLE IF NOT EXISTS files (
    id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '文件 UUID，全局唯一',
    user_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '文件所属账号 ID，用于归属校验',
    storage_target VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '存储目标标识，用于识别文件所在的对象存储',
    object_key VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '对象存储内的目录及文件名',
    public_url VARCHAR(1536) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '对象的稳定 HTTPS 读取地址',
    upload_id VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '上传幂等标识，同次重试复用预留对象',
    kind TINYINT UNSIGNED NOT NULL DEFAULT 4 COMMENT '文件种类，1 图片，2 视频，3 音频，4 其他',
    mime_type VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'application/octet-stream' COMMENT '文件的 MIME 类型',
    size_bytes BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT '文件大小，单位为字节',
    status TINYINT UNSIGNED NOT NULL DEFAULT 1 COMMENT '文件状态，1 待上传，2 可用，3 删除中，4 已删除',
    created_at DATETIME NOT NULL DEFAULT (UTC_TIMESTAMP()) COMMENT '上传预留时间，UTC',
    updated_at DATETIME NOT NULL DEFAULT (UTC_TIMESTAMP()) COMMENT '文件状态最近更新时间，UTC',
    PRIMARY KEY (id),
    UNIQUE KEY files_target_object (storage_target, object_key),
    UNIQUE KEY files_target_upload (user_id, storage_target, upload_id),
    UNIQUE KEY files_public_url (public_url),
    CHECK (kind IN (1, 2, 3, 4)),
    CHECK (status IN (1, 2, 3, 4))
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COMMENT='对象存储文件登记';

CREATE TABLE IF NOT EXISTS file_references (
    canvas_id VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '引用所在画布 ID，用于查询和清理整张画布的引用',
    owner_type TINYINT UNSIGNED NOT NULL DEFAULT 1 COMMENT '引用来源，1 画布，2 节点，3 连线，4 画板，5 时间线，6 剪辑片段，7 历史版本',
    owner_id VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '引用来源记录的 ID，按来源类型解释',
    file_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT '被引用的文件 UUID，用于文件删除保护',
    PRIMARY KEY (canvas_id, owner_type, owner_id, file_id),
    KEY file_references_file (file_id),
    CHECK (owner_type IN (1, 2, 3, 4, 5, 6, 7))
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COMMENT='画布和历史版本使用的文件关系';
