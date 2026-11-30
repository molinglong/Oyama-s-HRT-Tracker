/**
 * Ask-AI client: talks to an aichatt instance's quick-chat endpoint
 * (`POST /api/quick-chat`, SSE) with an API token, and builds the compact
 * data summary that ships with a question.
 *
 * The endpoint streams `data: {...}` JSON lines; see the protocol comment in
 * aichatt's route. Nothing here is medical logic — the answer text is the
 * model's, and the panel says so.
 */
import type { DoseEvent, LabResult, SimulationResult } from '../domain/types';
import { getDoseAdvisory, getHormoneLevelAdvisory } from '../domain/advisories';
import type { PlanItem } from './plan';
import { adherenceOf, supplyStatus, type Regimen, type Supply } from './regimen';

export const DEFAULT_ASKAI_BASE = 'http://127.0.0.1:3456';
export const CLOUD_ASKAI_BASE = 'https://chat.yuban.icu';

const KEY_BASE = 'hrt-askai-base';
const KEY_TOKEN = 'hrt-askai-token';
const KEY_CONTEXT = 'hrt-askai-context';
const KEY_MODEL = 'hrt-askai-model';

export interface AskAiConfig {
    baseUrl: string;
    token: string;
    /** aichatt model id, e.g. `glm-5.3-flash` or `custom:<id>`; empty = auto. */
    model: string;
    /** Whether each question carries the data summary below. */
    includeContext: boolean;
}

const read = (key: string): string | null => {
    try {
        return localStorage.getItem(key);
    } catch {
        return null;
    }
};

export const loadAskAiConfig = (): AskAiConfig => ({
    baseUrl: read(KEY_BASE) || DEFAULT_ASKAI_BASE,
    token: read(KEY_TOKEN) || '',
    model: read(KEY_MODEL) || '',
    // Absent means on: the first question should already know the protocol.
    includeContext: read(KEY_CONTEXT) !== 'off',
});

export const saveAskAiConfig = (config: AskAiConfig): void => {
    try {
        localStorage.setItem(KEY_BASE, config.baseUrl.trim());
        localStorage.setItem(KEY_TOKEN, config.token.trim());
        localStorage.setItem(KEY_MODEL, config.model.trim());
        localStorage.setItem(KEY_CONTEXT, config.includeContext ? 'on' : 'off');
    } catch {
        // Storage full or blocked: the panel still works for this session.
    }
};

export class AskAiError extends Error {
    readonly status?: number;
    constructor(message: string, status?: number) {
        super(message);
        this.status = status;
    }
}

/** One line of the stream. Unknown fields are ignored on purpose. */
export interface QuickChatEvent {
    type?: string;
    value?: string;
    model?: string;
    vision?: boolean;
    toolName?: string;
}

const endpoint = (baseUrl: string, path: string): string => `${baseUrl.trim().replace(/\/+$/, '')}${path}`;

/** GET /api/quick-chat resolves the token and lists vision models: a cheap probe. */
export async function testAskAiConnection(config: Pick<AskAiConfig, 'baseUrl' | 'token'>): Promise<void> {
    const base = config.baseUrl.trim();
    if (!base || !config.token.trim()) throw new AskAiError('missing configuration');
    let res: Response;
    try {
        res = await fetch(endpoint(base, '/api/quick-chat'), {
            headers: { Authorization: `Bearer ${config.token.trim()}` },
        });
    } catch {
        throw new AskAiError('network');
    }
    if (res.status === 401) throw new AskAiError('unauthorized', 401);
    if (!res.ok) throw new AskAiError(`HTTP ${res.status}`, res.status);
}

export interface AskAiModelOption {
    id: string;
    name: string;
}

/**
 * GET /api/quick-chat lists the account's vision-capable models. Every one of
 * them also answers plain text, so this doubles as the model picker's list.
 */
export async function fetchAskAiModels(config: Pick<AskAiConfig, 'baseUrl' | 'token'>): Promise<AskAiModelOption[]> {
    const base = config.baseUrl.trim();
    if (!base || !config.token.trim()) throw new AskAiError('missing configuration');
    let res: Response;
    try {
        res = await fetch(endpoint(base, '/api/quick-chat'), {
            headers: { Authorization: `Bearer ${config.token.trim()}` },
        });
    } catch {
        throw new AskAiError('network');
    }
    if (res.status === 401) throw new AskAiError('unauthorized', 401);
    if (!res.ok) throw new AskAiError(`HTTP ${res.status}`, res.status);
    const body = (await res.json().catch(() => null)) as { visionModels?: unknown } | null;
    const list = body && Array.isArray(body.visionModels) ? body.visionModels : [];
    const options: AskAiModelOption[] = [];
    for (const entry of list) {
        if (!entry || typeof entry !== 'object') continue;
        const id = (entry as { id?: unknown }).id;
        const name = (entry as { name?: unknown }).name;
        if (typeof id === 'string' && id) options.push({ id, name: typeof name === 'string' && name ? name : id });
    }
    return options;
}

export interface StreamQuickChatOptions {
    config: Pick<AskAiConfig, 'baseUrl' | 'token' | 'model'>;
    messages: Array<{ role: 'user' | 'assistant'; content: string }>;
    signal?: AbortSignal;
    onEvent: (event: QuickChatEvent) => void;
    /** HRT 首页预测：让 aichatt 用「只输出 JSON」的 system，并关闭记忆注入 */
    hrtForecast?: boolean;
}

/**
 * Stream one answer. Resolves when the stream ends; caller inspects the
 * events to decide what to show. Throws AskAiError for transport-level
 * failures (bad token, wrong address, empty response).
 */
export async function streamQuickChat({ config, messages, signal, onEvent, hrtForecast }: StreamQuickChatOptions): Promise<void> {
    let res: Response;
    try {
        res = await fetch(endpoint(config.baseUrl, '/api/quick-chat'), {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${config.token.trim()}`,
            },
            body: JSON.stringify({
                ...(config.model.trim() ? { model: config.model.trim() } : {}),
                messages,
                ...(hrtForecast ? { hrtForecast: true } : {}),
            }),
            signal,
        });
    } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') throw err;
        throw new AskAiError('network');
    }
    if (!res.ok) {
        let message = `HTTP ${res.status}`;
        try {
            const body = (await res.json()) as { error?: unknown };
            if (typeof body.error === 'string' && body.error) message = body.error;
        } catch {
            // Non-JSON error body: the status code is all there is.
        }
        throw new AskAiError(message, res.status);
    }
    if (!res.body) throw new AskAiError('empty');

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let done = false;
    try {
        while (!done) {
            const chunk = await reader.read();
            if (chunk.done) break;
            buffer += decoder.decode(chunk.value, { stream: true });
            for (;;) {
                const newline = buffer.indexOf('\n');
                if (newline < 0) break;
                const line = buffer.slice(0, newline).replace(/\r$/, '').trim();
                buffer = buffer.slice(newline + 1);
                if (!line.startsWith('data:')) continue;
                const raw = line.slice(5).trim();
                if (!raw) continue;
                let event: QuickChatEvent;
                try {
                    event = JSON.parse(raw) as QuickChatEvent;
                } catch {
                    continue;
                }
                onEvent(event);
                if (event.type === 'done') done = true;
            }
        }
    } finally {
        reader.releaseLock();
    }
}

export interface AskAiContextInput {
    mode: 'transfem' | 'transmasc';
    weight: number;
    events: DoseEvent[];
    plan: PlanItem[];
    labResults: LabResult[];
    currentLevel: number;
    currentCPA: number;
    currentT: number;
    calibrationMethod: string;
    simulation: SimulationResult | null;
    nowH: number;
    /** The band key the Home status chip shows, e.g. 'status.level.mtf'. */
    statusKey?: string | null;
    /** Run-out forecast needs supplies and the inferred regimens. */
    supplies?: Supply[];
    regimens?: Regimen[];
    /** Personal-fit summary, when the app has one. */
    calibration?: { scale: number; kMul: number; n: number; fitErrPct: number | null } | null;
}

const DAY_H = 24;
const number = (value: number, digits = 1): string =>
    Number.isFinite(value) ? value.toFixed(digits).replace(/\.0+$/, '') : '—';

const localDate = (timeH: number): string => new Date(timeH * 3600000).toLocaleDateString('sv-SE');

/**
 * A short, factual summary of what the app currently shows. Deliberately
 * aggregate: no ids, no notes, nothing that identifies the person.
 */
export function buildAskAiContext(input: AskAiContextInput, t: (key: string) => string): string {
    const {
        mode,
        weight,
        events,
        plan,
        labResults,
        currentLevel,
        currentCPA,
        currentT,
        calibrationMethod,
        simulation,
        nowH,
        statusKey,
        supplies,
        regimens,
        calibration,
    } = input;
    const lines: string[] = [];
    const isMasc = mode === 'transmasc';

    lines.push('以下是用户应用里的数据摘要（提问时自动附带，供你判断）：');
    lines.push(`现在的本地时间：${new Date(nowH * 3600000).toLocaleString('sv-SE').slice(0, 16)}`);
    lines.push(`HRT 模式：${isMasc ? '男性化（睾酮）' : '女性化（雌二醇）'}；体重 ${number(weight, 0)} kg`);
    if (isMasc) {
        lines.push(`当前估算总睾酮：${number(currentT, 0)} ng/dL`);
    } else {
        lines.push(`当前估算雌二醇：${number(currentLevel)} pg/mL`);
        if (currentCPA > 0) lines.push(`当前估算醋酸环丙孕酮：${number(currentCPA, 2)} ng/mL`);
    }
    lines.push(`模型校准方式：${calibrationMethod}（仅作背景，不要展开讲算法）`);
    if (statusKey) lines.push(`应用给当前估算的档位：${t(statusKey)}`);
    if (calibration && calibration.n > 0) {
        const err = calibration.fitErrPct === null ? '' : `，残差约 ±${number(calibration.fitErrPct, 0)}%`;
        lines.push(
            `个人校准：浓度倍数 ×${number(calibration.scale, 2)}、清除 ×${number(calibration.kMul, 2)}，用 ${calibration.n} 张化验拟合${err}`,
        );
    }

    const since = nowH - 30 * DAY_H;
    const recent = events.filter(e => e.timeH >= since && e.timeH <= nowH);
    if (recent.length) {
        const totalMG = recent.reduce((sum, e) => sum + e.doseMG, 0);
        const days = new Set(recent.map(e => localDate(e.timeH))).size;
        lines.push(`近 30 天：${recent.length} 次给药，合计 ${number(totalMG, 0)} mg，覆盖 ${days} 天`);
    } else {
        lines.push('近 30 天没有给药记录');
    }

    const today = localDate(nowH);
    const todayEvents = events.filter(e => localDate(e.timeH) === today);
    if (todayEvents.length) {
        const times = todayEvents.map(e => new Date(e.timeH * 3600000).toTimeString().slice(0, 5)).join(' / ');
        lines.push(`今天已记录 ${todayEvents.length} 次，时间：${times}`);
    } else {
        lines.push('今天还没有给药记录');
    }

    if (plan.length) {
        lines.push('当前用药方案：');
        for (const item of plan) {
            const every = item.everyDays === 1 ? '每天' : `每 ${number(item.everyDays)} 天`;
            const times = item.everyDays === 1 && item.timesPerDay > 1 ? `，每天 ${item.timesPerDay} 次` : '';
            lines.push(
                `- ${t(`ester.${item.ester}`)} ${t(`route.${item.route}`)} ${number(item.doseMG, 2)} mg，${every}${times}`,
            );
        }
    }

    // --- What the app already concluded on its own (not the model's work) ---
    const topRegimens = (regimens ?? [])
        .slice()
        .sort((a, b) => b.lastH - a.lastH)
        .slice(0, 4);
    if (topRegimens.length) {
        lines.push('应用从记录里识别出的用药规律：');
        for (const r of topRegimens) {
            const lateH = nowH - r.nextH;
            const due =
                lateH > 1
                    ? `下一剂已逾期约 ${number(lateH, 0)} 小时`
                    : `下一剂约在 ${number(Math.max(0, -lateH), 0)} 小时后`;
            lines.push(
                `- ${t(`ester.${r.ester}`)} ${t(`route.${r.route}`)} 每 ${number(r.intervalH, 0)} 小时一次，${due}`,
            );
        }
        const adherence = adherenceOf(topRegimens[0], events);
        lines.push(
            `依从性（按最近使用的规律统计）：漏服约 ${number(adherence.missRate * 100, 0)}%，时间抖动 ±${number(adherence.jitterSdH, 1)} 小时`,
        );
    }

    const doseAdvisory = getDoseAdvisory(events, nowH);
    if (doseAdvisory) {
        const text: Record<string, string> = {
            e2_cpa: '雌二醇与 CPA 的摄入量同时高于常用范围',
            e2: '雌二醇摄入量高于常用范围',
            cpa: 'CPA 摄入量高于常用范围',
            t: '睾酮摄入量高于常用范围',
        };
        lines.push(`应用内置的剂量提醒：${text[doseAdvisory.kind] ?? doseAdvisory.kind}`);
    }
    const hormoneAdvisory = getHormoneLevelAdvisory(labResults);
    if (hormoneAdvisory) {
        lines.push(
            `应用内置的化验提醒：${hormoneAdvisory.kind === 'both_low' ? '最近雌二醇与睾酮都偏低' : '最近雌二醇与睾酮都偏高'}（30 天内成对比较）`,
        );
    }

    const running = (supplies ?? [])
        .map(s => supplyStatus(s, events, regimens ?? [], nowH))
        .filter(s => s.runOutH !== null && s.runOutH / 24 <= 45)
        .sort((a, b) => (a.runOutH ?? 0) - (b.runOutH ?? 0))
        .slice(0, 3);
    if (running.length) {
        lines.push('库存按最近用量推算：');
        for (const s of running) {
            lines.push(
                `- ${t(`ester.${s.supply.ester}`)}：剩 ${number(s.remaining, 0)} mg，约 ${number((s.runOutH ?? 0) / 24, 0)} 天用完`,
            );
        }
    }

    const lastLabH = labResults.reduce((mx, r) => Math.max(mx, r.timeH), -Infinity);
    if (Number.isFinite(lastLabH)) lines.push(`距上一次化验：${number((nowH - lastLabH) / DAY_H, 0)} 天`);
    const lastDoseH = events.reduce((mx, e) => (e.timeH <= nowH ? Math.max(mx, e.timeH) : mx), -Infinity);
    if (Number.isFinite(lastDoseH)) lines.push(`距最后一次给药：${number(nowH - lastDoseH, 0)} 小时`);

    if (simulation) {
        const values: number[] = isMasc ? simulation.concNGdL_T : simulation.concPGmL_E2;
        let low = Infinity;
        let high = -Infinity;
        for (let i = 0; i < simulation.timeH.length; i++) {
            const h = simulation.timeH[i];
            if (h < since || h > nowH + 24) continue;
            const v = values[i];
            if (!Number.isFinite(v)) continue;
            if (v < low) low = v;
            if (v > high) high = v;
        }
        if (Number.isFinite(low) && Number.isFinite(high)) {
            const unit = isMasc ? 'ng/dL' : 'pg/mL';
            lines.push(
                `近 30 天模型估算范围：${number(low)}–${number(high)} ${unit}（未校准的个人因子已在上面的当前值里）`,
            );
        }
    }

    const labs = labResults
        .slice()
        .sort((a, b) => b.timeH - a.timeH)
        .slice(0, 3);
    if (labs.length) {
        lines.push('最近的检查结果：');
        for (const lab of labs) lines.push(`- ${localDate(lab.timeH)}：${number(lab.concValue, 1)} ${lab.unit}`);
    }

    lines.push('注意：以上均为药代动力学模型的估算，不是实测；回答不要下诊断，必要时提醒以抽血和医生意见为准。');
    return lines.join('\n');
}


// --- 首页「AI 分析」 -------------------------------------------------------

export interface AskAiAnalysisPhase {
    label: string;
    confidence: 'low' | 'medium' | 'high';
    reason?: string;
}

export interface AskAiAnalysis {
    headline: string;
    phase: AskAiAnalysisPhase | null;
    level: string;
    feelings: string[];
    watch: string[];
    basis: string[];
    disclaimer: string;
}

export interface AskAiAnalysisResult {
    analysis: AskAiAnalysis;
    model?: string;
}

function parseAnalysis(text: string): AskAiAnalysis | null {
    let raw = text.trim();
    if (raw.startsWith('```')) raw = raw.replace(/^```(?:json)?s*/i, '').replace(/```s*$/, '');
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    try {
        const j = JSON.parse(raw.slice(start, end + 1)) as Record<string, unknown>;
        const headline = typeof j.headline === 'string' ? j.headline.trim().slice(0, 120) : '';
        if (!headline) return null;
        const phaseRaw = j.phase && typeof j.phase === 'object' ? (j.phase as Record<string, unknown>) : null;
        const phase: AskAiAnalysisPhase | null =
            phaseRaw && typeof phaseRaw.label === 'string' && phaseRaw.label.trim()
                ? {
                      label: String(phaseRaw.label).trim().slice(0, 40),
                      confidence:
                          phaseRaw.confidence === 'high' ||
                          phaseRaw.confidence === 'medium' ||
                          phaseRaw.confidence === 'low'
                              ? phaseRaw.confidence
                              : 'low',
                      reason: typeof phaseRaw.reason === 'string' ? phaseRaw.reason.trim().slice(0, 60) : undefined,
                  }
                : null;
        const list = (v: unknown, max: number): string[] =>
            Array.isArray(v)
                ? v.filter((x): x is string => typeof x === 'string' && !!x.trim())
                      .map(x => x.trim().slice(0, 80))
                      .slice(0, max)
                : [];
        return {
            headline,
            phase,
            level: typeof j.level === 'string' ? j.level.trim().slice(0, 120) : '',
            feelings: list(j.feelings, 3),
            watch: list(j.watch, 3),
            basis: list(j.basis, 4),
            disclaimer:
                typeof j.disclaimer === 'string' && j.disclaimer.trim()
                    ? j.disclaimer.trim().slice(0, 120)
                    : '模型解读，不替代抽血与医嘱。',
        };
    } catch {
        return null;
    }
}

/**
 * 让 aichatt 基于事实清单做一次水平分析（阶段/解读/感受/观察）。
 * 事实文本由调用方拼好；这里只管收流与解析。
 */
export async function requestAskAiAnalysis(opts: {
    config: Pick<AskAiConfig, 'baseUrl' | 'token' | 'model'>;
    facts: string;
    signal?: AbortSignal;
}): Promise<AskAiAnalysisResult> {
    let text = '';
    let streamError: string | null = null;
    let model: string | undefined;
    await streamQuickChat({
        config: opts.config,
        hrtForecast: true,
        signal: opts.signal,
        messages: [{ role: 'user', content: opts.facts }],
        onEvent: event => {
            if (event.type === 'text' && typeof event.value === 'string') text += event.value;
            else if (event.type === 'meta' && typeof event.model === 'string') model = event.model;
            else if (event.type === 'error' && typeof event.value === 'string') streamError = event.value;
        },
    });
    if (streamError) throw new AskAiError(streamError);
    const analysis = parseAnalysis(text);
    if (!analysis) throw new AskAiError('bad_format');
    return { analysis, model };
}
