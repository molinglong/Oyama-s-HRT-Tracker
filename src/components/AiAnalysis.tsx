import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DoseEvent, LabResult } from '../domain/types';
import type { PlanItem } from '../utils/plan';
import { useHRTMode } from '../contexts/HRTModeContext';
import { loadAskAiConfig, requestAskAiAnalysis, type AskAiAnalysis } from '../utils/askAi';

/**
 * 首页「AI 分析」—— 贴在当前估算读数下的一行：阶段（相当于卵泡期/黄体期…）、
 * 水平解读、可能感受与观察点。不做剂量排程、不给加药减药建议。
 *
 * 数据：当前模式/估算/应用档位/方案/近 30 天剂量/最近化验 → aichatt quick-chat
 * （hrtForecast: true，只出 JSON）。结果缓存 30 分钟，方案或记录一变即作废。
 * 没配令牌时点击会把用户带到「问 AI」的连接设置。
 */

const CACHE_KEY = 'hrt-askai-analysis-v1';
const CACHE_TTL_MS = 30 * 60 * 1000;

interface CacheShape {
    at: number;
    key: string;
    analysis: AskAiAnalysis;
    model?: string;
}

const readCache = (): CacheShape | null => {
    try {
        const raw = localStorage.getItem(CACHE_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as CacheShape;
        if (!parsed || typeof parsed.at !== 'number' || !parsed.analysis) return null;
        return parsed;
    } catch {
        return null;
    }
};

const writeCache = (value: CacheShape): void => {
    try {
        localStorage.setItem(CACHE_KEY, JSON.stringify(value));
    } catch {
        /* 存不下就只在本次会话显示 */
    }
};

export interface AiAnalysisProps {
    t: (key: string) => string;
    currentLevel: number;
    currentCPA: number;
    currentT: number;
    events: DoseEvent[];
    plan: PlanItem[];
    labResults: LabResult[];
    nowH: number;
    statusLabel?: string | null;
}

const num = (v: number, digits = 1): string =>
    Number.isFinite(v) ? v.toFixed(digits).replace(/\.0+$/, '') : '—';
const localDate = (timeH: number): string => new Date(timeH * 3600000).toLocaleDateString('sv-SE');
const localTime = (timeH: number): string => new Date(timeH * 3600000).toTimeString().slice(0, 5);

/** 应用自己的分档阈值，作为事实给模型（不是模型编的）。 */
const FEM_BANDS =
    '应用阈值（雌二醇 pg/mL）：>300 高于参考范围；100–200 非针剂 GAHT 目标；70–300 相当于黄体期；30–70 相当于卵泡期；8–30 男性参考范围；<8 偏低。';
const MASC_BANDS =
    '应用阈值（总睾酮 ng/dL）：>1000 高于参考；600–1000 接近上限；300–600 男性参考范围；100–300 未达目标；<100 偏低。';

const AiAnalysis: React.FC<AiAnalysisProps> = ({
    t,
    currentLevel,
    currentCPA,
    currentT,
    events,
    plan,
    labResults,
    nowH,
    statusLabel,
}) => {
    const { isTransmasc } = useHRTMode();
    const [config] = useState(loadAskAiConfig);
    const [analysis, setAnalysis] = useState<AskAiAnalysis | null>(null);
    const [model, setModel] = useState<string | undefined>(undefined);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const abortRef = useRef<AbortController | null>(null);

    const configured = !!config.baseUrl.trim() && !!config.token.trim();

    /** 方案 / 记录 / 日期一变，旧分析就不作数。 */
    const factsKey = useMemo(() => {
        const last = events.reduce((acc, e) => Math.max(acc, e.timeH), 0);
        return [
            isTransmasc ? 'masc' : 'fem',
            plan.length,
            plan.map(p => `${p.ester}${p.doseMG}`).join(','),
            events.length,
            Math.round(last * 100) / 100,
            labResults.length,
            localDate(nowH),
        ].join('|');
    }, [isTransmasc, plan, events, labResults.length, nowH]);

    useEffect(() => {
        const cached = readCache();
        if (cached && cached.key === factsKey && Date.now() - cached.at < CACHE_TTL_MS) {
            setAnalysis(cached.analysis);
            setModel(cached.model);
            setError(null);
        } else {
            setAnalysis(null);
            setModel(undefined);
        }
    }, [factsKey]);

    useEffect(() => () => abortRef.current?.abort(), []);

    const buildFacts = useCallback((): string => {
        const lines: string[] = [];
        lines.push(`现在：${new Date(nowH * 3600000).toLocaleString('sv-SE').slice(0, 16)}`);
        lines.push(`模式：${isTransmasc ? '男性化（睾酮）' : '女性化（雌二醇/CPA）'}`);
        if (isTransmasc) lines.push(`当前估算总睾酮：${num(currentT, 0)} ng/dL`);
        else {
            lines.push(`当前估算雌二醇：${num(currentLevel)} pg/mL`);
            if (currentCPA > 0) lines.push(`当前估算醋酸环丙孕酮：${num(currentCPA, 2)} ng/mL`);
        }
        lines.push(`应用给当前估值的档位：${statusLabel ?? '未给出'}`);
        lines.push(isTransmasc ? MASC_BANDS : FEM_BANDS);

        if (plan.length) {
            lines.push('当前方案：');
            for (const item of plan) {
                const every = item.everyDays === 1 ? '每天' : `每 ${num(item.everyDays)} 天`;
                const times = item.everyDays === 1 && item.timesPerDay > 1 ? ` ×${item.timesPerDay}` : '';
                lines.push(`- ${item.route} ${item.ester} ${num(item.doseMG, 2)} mg，${every}${times}`);
            }
            // 注射/间隔型方案：距上次给药 + 间隔，帮助判断处在周期的哪一段
            const top = plan[0];
            const last = events.reduce((acc, e) => (e.timeH > acc ? e.timeH : acc), 0);
            if (last > 0 && top) {
                const sinceH = nowH - last;
                lines.push(
                    `距上次给药：约 ${num(sinceH, 0)} 小时；最近一项方案间隔：每 ${num(top.everyDays)} 天${top.timesPerDay > 1 ? ` ×${top.timesPerDay}` : ''}。`,
                );
            }
        } else lines.push('当前方案：未设置');

        const recent = events
            .filter(e => e.timeH >= nowH - 30 * 24 && e.timeH <= nowH + 6)
            .sort((a, b) => b.timeH - a.timeH);
        if (recent.length) {
            const total = recent.reduce((s, e) => s + e.doseMG, 0);
            const days = new Set(recent.map(e => localDate(e.timeH))).size;
            lines.push(`近 30 天：${recent.length} 次给药，合计 ${num(total)} mg，覆盖 ${days} 天`);
            lines.push('最近记录：');
            for (const e of recent.slice(0, 6)) {
                lines.push(`- ${localDate(e.timeH)} ${localTime(e.timeH)} ${e.route} ${e.ester} ${num(e.doseMG, 2)}mg`);
            }
        } else lines.push('近 30 天：没有给药记录');

        const labs = [...labResults].sort((a, b) => b.timeH - a.timeH).slice(0, 4);
        if (labs.length) {
            lines.push('最近化验：');
            for (const l of labs) {
                lines.push(`- ${localDate(l.timeH)} ${localTime(l.timeH)} ${l.concValue} ${l.unit}`);
            }
        } else lines.push('最近化验：无');
        return lines.join('\n');
    }, [currentCPA, currentLevel, currentT, events, isTransmasc, labResults, nowH, plan, statusLabel]);

    const run = useCallback(async () => {
        if (busy) return;
        if (!configured) {
            window.dispatchEvent(new CustomEvent('hrt:askai-open'));
            return;
        }
        abortRef.current?.abort();
        const controller = new AbortController();
        abortRef.current = controller;
        setBusy(true);
        setError(null);
        try {
            const result = await requestAskAiAnalysis({
                config,
                facts: buildFacts(),
                signal: controller.signal,
            });
            setAnalysis(result.analysis);
            setModel(result.model);
            writeCache({ at: Date.now(), key: factsKey, analysis: result.analysis, model: result.model });
        } catch (err) {
            if (err instanceof DOMException && err.name === 'AbortError') return;
            setError(err instanceof Error ? err.message : t('askai.analysis.failed'));
        } finally {
            setBusy(false);
        }
    }, [busy, buildFacts, config, configured, factsKey, t]);

    const confidence = analysis?.phase ? t('askai.analysis.conf.' + analysis.phase.confidence) : '';

    return (
        <div className="mt-4 border-t border-(length:--hairline) border-[var(--border)] pt-2.5">
            <div className="flex items-baseline justify-between gap-3">
                <span className="text-xs font-medium text-[var(--text-muted)]">{t('askai.analysis.title')}</span>
                {analysis ? (
                    <button
                        type="button"
                        onClick={() => void run()}
                        disabled={busy}
                        className="tap-target shrink-0 text-xs font-medium text-[var(--accent-ink)] disabled:opacity-50"
                    >
                        {t('askai.analysis.again')}
                    </button>
                ) : (
                    <button
                        type="button"
                        onClick={() => void run()}
                        disabled={busy}
                        className="tap-target inline-flex shrink-0 items-center gap-1 text-xs font-medium text-[var(--accent-ink)] disabled:opacity-50"
                    >
                        {busy ? t('askai.analysis.loading') : t('askai.analysis.cta')}
                        {busy ? null : <span aria-hidden="true">›</span>}
                    </button>
                )}
            </div>

            {analysis ? (
                <div className="mt-1 space-y-1">
                    <p className="text-sm leading-relaxed text-[var(--text)]">{analysis.headline}</p>
                    {analysis.phase ? (
                        <p className="text-xs text-[var(--text-muted)]">
                            {t('askai.analysis.phase')}
                            <span className="ms-1.5 text-[var(--text)]">{analysis.phase.label}</span>
                            <span className="ms-1.5">
                                {t('askai.analysis.confidence')}
                                {confidence}
                            </span>
                            {analysis.phase.reason ? <span className="ms-1.5">· {analysis.phase.reason}</span> : null}
                        </p>
                    ) : null}
                    {analysis.level ? (
                        <p className="text-xs leading-relaxed text-[var(--text-muted)]">{analysis.level}</p>
                    ) : null}
                    {analysis.feelings.length ? (
                        <p className="text-xs leading-relaxed text-[var(--text-muted)]">
                            {t('askai.analysis.feelings')}
                            {analysis.feelings.join(' · ')}
                        </p>
                    ) : null}
                    {analysis.watch.length ? (
                        <p className="text-xs leading-relaxed text-[var(--text-muted)]">
                            {t('askai.analysis.watch')}
                            {analysis.watch.join(' · ')}
                        </p>
                    ) : null}
                    <p className="text-[11px] leading-relaxed text-[var(--text-muted)]">
                        {analysis.disclaimer}
                        {model ? ` · ${model}` : ''}
                    </p>
                </div>
            ) : null}

            {error ? (
                <p className="mt-1 text-xs leading-relaxed text-[var(--text-muted)]">
                    {error === 'bad_format' ? t('askai.analysis.bad_format') : error}
                </p>
            ) : null}

            {!configured ? (
                <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-muted)]">{t('askai.analysis.need_setup')}</p>
            ) : null}
        </div>
    );
};

export default AiAnalysis;