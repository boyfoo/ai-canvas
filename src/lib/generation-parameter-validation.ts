import type { GenerationParameterField, ProviderGenerationParameters, ProviderParameterContext } from "@/lib/generation-parameter-types";

export function parameterValidationError(fields: GenerationParameterField[], values: Record<string, unknown>, stringValues = false): string {
    for (const field of fields) {
        if (field.hidden) continue;
        const raw = field.forcedValue ?? values[field.key];
        if (raw === undefined) continue;
        if (raw === null || raw === "") return `${field.label}不能为空值`;
        if (field.disabled && field.forcedValue === undefined) return `${field.label}：${field.disabled}`;
        const custom = field.validate?.(raw);
        if (custom) return custom;
        const value = field.read ? field.read(raw) : raw;
        if (field.type === "boolean" && (stringValues ? !["true", "false"].includes(String(value)) : typeof value !== "boolean")) return `${field.label}需为开关值`;
        if (field.type === "number") {
            const numeric = Number(value);
            const special = field.specialValues?.some((item) => item.value === numeric);
            if (
                (!stringValues && typeof value !== "number") ||
                !Number.isFinite(numeric) ||
                (!special &&
                    ((field.min !== undefined && numeric < field.min) ||
                        (field.max !== undefined && numeric > field.max) ||
                        (field.step !== undefined && Math.abs((numeric - (field.min ?? 0)) / field.step - Math.round((numeric - (field.min ?? 0)) / field.step)) > 1e-7)))
            )
                return `${field.label}需为 ${field.min ?? "不限"}–${field.max ?? "不限"} 之间的数值${field.step ? `，步长 ${field.step}` : ""}${field.specialValues?.length ? `，或选择${field.specialValues.map((item) => item.label).join("、")}` : ""}`;
        }
        if (field.type === "text" && (typeof value !== "string" || (field.maxLength !== undefined && value.length > field.maxLength))) return `${field.label}需为${field.maxLength ? `不超过 ${field.maxLength} 字的` : ""}文本`;
        if (field.type === "select" && !field.options?.some((option) => option.value === String(value))) return `${field.label}不支持当前取值：${String(value)}`;
    }
    return "";
}

/** 按当前场景校验并投影扩展参数，模式生成的字段始终由合同决定。 */
export function projectGenerationParameters(definition: ProviderGenerationParameters, context: ProviderParameterContext): Record<string, unknown> {
    const fields = definition.fields(context).filter(field => !field.hidden);
    const selected = Object.fromEntries(fields
        .filter(field => field.forcedValue !== undefined || context.values[field.key] !== undefined)
        .map(field => [field.key, field.forcedValue ?? context.values[field.key]]));
    const effectiveContext = { ...context, values: selected };
    const error = parameterValidationError(fields, selected) || definition.validate?.(effectiveContext);
    if (error) throw new Error(error);
    const operation = definition.operations?.(effectiveContext).find(mode => mode.value === context.operation);
    return { ...selected, ...operation?.requestOptions };
}
