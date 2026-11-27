type ModelConfigFile = { model: string };

const prefix = "../contracts/models/";
const files = import.meta.glob<ModelConfigFile>("../contracts/models/*/*/config.json", { eager: true, import: "default" });
const groups = new Map<string, Map<string, ModelConfigFile>>();

for (const [path, config] of Object.entries(files)) {
    if (typeof config?.model !== "string" || !config.model.trim() || config.model.trim() !== config.model) {
        throw new Error(`模型配置缺少有效的 model 字段：${path}`);
    }
    const group = path.slice(prefix.length).split("/")[0];
    const models = groups.get(group) ?? new Map<string, ModelConfigFile>();
    if (models.has(config.model)) throw new Error(`同组模型配置的调用 ID 重复：${path}`);
    models.set(config.model, config);
    groups.set(group, models);
}

/** 各组由实际消费数据的适配器声明结构，目录名用于隔离不同接入方的型号。 */
export function modelConfigsFor<T extends ModelConfigFile>(group: string): T[] {
    return Array.from(groups.get(group)?.values() ?? []) as T[];
}

export function modelConfigFor<T extends ModelConfigFile>(group: string, model: string): T | undefined {
    return groups.get(group)?.get(model) as T | undefined;
}
