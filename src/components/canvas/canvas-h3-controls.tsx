import { Button, InputNumber, Select } from "antd";
import { h3ModelConfig, isH3Style, type H3VideoOptions } from "@/lib/h3-video";
import type { CanvasNodeMetadata } from "@/types/canvas";

export function CanvasH3UnsupportedFrames({ model, metadata, onChange }: { model: string; metadata?: CanvasNodeMetadata; onChange: (patch: Partial<CanvasNodeMetadata>) => void }) {
    const endUnsupported = isH3Style(model) && metadata?.videoEndFrameNodeId;
    const middleUnsupported = Boolean(metadata?.videoMiddleFrameNodeId || metadata?.videoMiddleFrameTime !== undefined);
    if (!endUnsupported && !middleUnsupported) return null;
    return <div className="mt-2 flex flex-col gap-2 rounded-lg border border-[var(--color-border)] px-3 py-2 text-[var(--fs-label)]"><span>当前模型不支持此前选择的尾帧或中间帧。</span><Button size="small" onClick={() => onChange({ ...(endUnsupported ? { videoEndFrameNodeId: undefined } : {}), videoMiddleFrameNodeId: undefined, videoMiddleFrameTime: undefined })}>清除不支持的帧设置</Button></div>;
}

export function CanvasH3Controls({ model, value = {}, onChange, duration, onDurationChange }: { model: string; value?: H3VideoOptions; onChange: (value: H3VideoOptions) => void; duration?: string; onDurationChange?: (value: string) => void }) {
    const config = h3ModelConfig(model);
    if (!config) return null;
    const { duration: durationConfig, prompt_expansion_mode: expansion, damage_level: damage } = config;
    return (
        <details className="rounded-lg px-3 py-2" data-canvas-no-zoom>
            <summary className="cursor-pointer text-[var(--fs-label)]">MiniMax H3 高级设置</summary>
            <div className="mt-3 flex flex-col gap-3 text-[var(--fs-label)]">
                {durationConfig.step < 1 && onDurationChange ? (
                    <label className="flex min-w-0 items-center justify-between gap-3">
                        <span>时长（秒）</span>
                        <InputNumber
                            aria-label="H3 时长（秒）"
                            size="small"
                            min={durationConfig.min}
                            max={durationConfig.max}
                            step={durationConfig.step}
                            value={Number(duration || durationConfig.default)}
                            onChange={(v) => {
                                if (v != null) onDurationChange(String(v));
                            }}
                        />
                    </label>
                ) : null}
                {expansion ? (
                    <label className="flex min-w-0 items-center justify-between gap-3">
                        <span>提示词增强</span>
                        <Select aria-label="提示词增强" size="small" className="w-28" classNames={{ popup: { root: "canvas-h3-option-popup" } }} value={value.prompt_expansion_mode || expansion.default} options={expansion.options} onChange={(mode) => onChange({ ...value, prompt_expansion_mode: mode })} />
                    </label>
                ) : null}
                <label className="flex min-w-0 items-center justify-between gap-3">
                    <span>随机种子</span>
                    <InputNumber
                        aria-label="随机种子"
                        size="small"
                        className="!w-28"
                        precision={0}
                        min={-Number.MAX_SAFE_INTEGER}
                        max={Number.MAX_SAFE_INTEGER}
                        value={value.seed}
                        placeholder="留空随机"
                        onChange={(seed) => onChange({ ...value, seed: seed == null ? undefined : seed })}
                    />
                </label>
                {damage ? (
                    <label className="flex min-w-0 items-center justify-between gap-3">
                        <span>磁带磨损</span>
                        <Select
                            aria-label="磁带磨损"
                            classNames={{ popup: { root: "canvas-h3-option-popup" } }}
                            size="small"
                            value={value.damage_level || damage.default}
                            options={damage.options}
                            onChange={(damage_level) => onChange({ ...value, damage_level })}
                        />
                    </label>
                ) : null}
            </div>
        </details>
    );
}
