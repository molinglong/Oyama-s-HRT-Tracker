import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Close, Gear } from './icons';
import AiMarkdown from './AiMarkdown';
import {
    AskAiError,
    buildAskAiContext,
    CLOUD_ASKAI_BASE,
    DEFAULT_ASKAI_BASE,
    fetchAskAiModels,
    loadAskAiConfig,
    type AskAiConfig,
    type AskAiContextInput,
    saveAskAiConfig,
    streamQuickChat,
    testAskAiConnection,
} from '../utils/askAi';

interface ChatMessage {
    role: 'user' | 'assistant';
    content: string;
}

const CHAT_KEY = 'hrt-askai-chat-v1';
const MAX_KEPT = 40;
/** The endpoint accepts 16; sending fewer keeps the request small. */
const MAX_SENT = 12;

const loadChat = (): ChatMessage[] => {
    try {
        const parsed = JSON.parse(localStorage.getItem(CHAT_KEY) || '[]') as unknown;
        if (!Array.isArray(parsed)) return [];
        return parsed
            .filter(
                (m): m is ChatMessage =>
                    !!m &&
                    typeof m === 'object' &&
                    ((m as ChatMessage).role === 'user' || (m as ChatMessage).role === 'assistant') &&
                    typeof (m as ChatMessage).content === 'string',
            )
            .slice(-MAX_KEPT);
    } catch {
        return [];
    }
};

const saveChat = (messages: ChatMessage[]): void => {
    try {
        localStorage.setItem(CHAT_KEY, JSON.stringify(messages.slice(-MAX_KEPT)));
    } catch {
        // Storage unavailable: the conversation lives for this visit only.
    }
};

export interface AskAiPanelProps {
    t: (key: string) => string;
    context: AskAiContextInput;
}

const needSetup = (config: AskAiConfig): boolean => !config.baseUrl.trim() || !config.token.trim();

/**
 * The floating "ask AI" assistant. It talks straight to an aichatt instance
 * (see utils/askAi.ts); the settings inside the panel hold the address and the
 * API token, both kept in this browser only.
 */
const AskAiPanel: React.FC<AskAiPanelProps> = ({ t, context }) => {
    const [open, setOpen] = useState(false);
    const [messages, setMessages] = useState<ChatMessage[]>(loadChat);
    const [input, setInput] = useState('');
    const [busy, setBusy] = useState(false);
    const [streaming, setStreaming] = useState('');
    const [error, setError] = useState<string | null>(null);
    const [settingsOpen, setSettingsOpen] = useState(false);
    const [config, setConfig] = useState<AskAiConfig>(loadAskAiConfig);
    const [baseDraft, setBaseDraft] = useState(config.baseUrl);
    const [tokenDraft, setTokenDraft] = useState(config.token);
    const [modelDraft, setModelDraft] = useState(config.model);
    const [testState, setTestState] = useState<'idle' | 'testing' | 'ok' | 'fail'>('idle');
    const [modelOptions, setModelOptions] = useState<{ id: string; name: string }[]>([]);
    const [modelsState, setModelsState] = useState<'idle' | 'loading' | 'ok' | 'fail'>('idle');

    // 首页「AI 预测」没配令牌时会派这个事件把用户带到连接设置
    useEffect(() => {
        const openSettings = () => {
            setOpen(true);
            setSettingsOpen(true);
        };
        window.addEventListener('hrt:askai-open', openSettings);
        return () => window.removeEventListener('hrt:askai-open', openSettings);
    }, []);

    const abortRef = useRef<AbortController | null>(null);
    const scrollRef = useRef<HTMLDivElement>(null);
    const inputRef = useRef<HTMLTextAreaElement>(null);
    const [lastQuestion, setLastQuestion] = useState('');

    // Keep the newest line in view, including while the answer streams in.
    useEffect(() => {
        const el = scrollRef.current;
        if (el) el.scrollTop = el.scrollHeight;
    }, [messages, streaming, busy, open, error]);

    useEffect(() => {
        if (open) inputRef.current?.focus();
    }, [open]);

    /** Closing stops a streaming answer and drops its half-written text. */
    const close = useCallback(() => {
        abortRef.current?.abort();
        abortRef.current = null;
        setBusy(false);
        setStreaming('');
        setOpen(false);
    }, []);

    useEffect(() => {
        if (!open) return;
        const onKey = (e: KeyboardEvent) => {
            if (e.key === 'Escape') close();
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [open, close]);

    const persist = useCallback((next: ChatMessage[]) => {
        setMessages(next);
        saveChat(next);
    }, []);

    const applyConfig = (next: AskAiConfig) => {
        setConfig(next);
        saveAskAiConfig(next);
    };

    const send = async (preset?: string) => {
        const text = (preset ?? input).trim();
        if (!text || busy) return;
        const live = loadAskAiConfig();
        if (needSetup(live)) {
            setSettingsOpen(true);
            setError(t('askai.not_configured'));
            return;
        }
        setError(null);
        if (preset === undefined) setInput('');
        setLastQuestion(text);

        const userMessage: ChatMessage = { role: 'user', content: text };
        const history = [...messages, userMessage];
        setMessages(history);
        saveChat(history);

        const payload = history.slice(-MAX_SENT).map((m, index, list) => {
            if (index === list.length - 1 && live.includeContext) {
                return { role: m.role, content: `${m.content}\n\n---\n${buildAskAiContext(context, t)}` };
            }
            return { role: m.role, content: m.content };
        });

        const controller = new AbortController();
        abortRef.current = controller;
        setBusy(true);
        setStreaming('');

        let answer = '';
        let failed: string | null = null;
        try {
            await streamQuickChat({
                config: live,
                messages: payload,
                signal: controller.signal,
                onEvent: event => {
                    if (event.type === 'text' && typeof event.value === 'string') {
                        answer += event.value;
                        setStreaming(answer);
                    } else if (event.type === 'error' && typeof event.value === 'string') {
                        failed = event.value;
                    }
                },
            });
        } catch (err) {
            if (!(err instanceof DOMException && err.name === 'AbortError')) {
                if (err instanceof AskAiError) {
                    if (err.status === 401) failed = t('askai.error_auth');
                    else if (err.message === 'network') failed = t('askai.error_network');
                    else failed = err.message;
                } else {
                    failed = err instanceof Error ? err.message : String(err);
                }
            }
        } finally {
            abortRef.current = null;
            setBusy(false);
            setStreaming('');
        }

        const trimmed = answer.trim();
        if (failed && !trimmed) {
            setError(failed);
            return;
        }
        const settled = trimmed ? trimmed : `${failed ?? t('askai.empty_answer')}`;
        persist([...history, { role: 'assistant', content: settled }]);
        if (failed && trimmed) setError(failed);
    };

    const stop = () => {
        abortRef.current?.abort();
        abortRef.current = null;
    };

    const startNew = () => {
        stop();
        persist([]);
        setError(null);
    };

    const saveDraft = () => {
        const next: AskAiConfig = {
            baseUrl: baseDraft.trim() || DEFAULT_ASKAI_BASE,
            token: tokenDraft.trim(),
            model: modelDraft.trim(),
            includeContext: config.includeContext,
        };
        applyConfig(next);
        setSettingsOpen(false);
        setTestState('idle');
        setError(null);
    };

    const runTest = async () => {
        setTestState('testing');
        try {
            await testAskAiConnection({ baseUrl: baseDraft, token: tokenDraft });
            setTestState('ok');
        } catch {
            setTestState('fail');
        }
    };

    const loadModels = async () => {
        setModelsState('loading');
        try {
            const options = await fetchAskAiModels({ baseUrl: baseDraft, token: tokenDraft });
            setModelOptions(options);
            setModelsState('ok');
        } catch {
            setModelOptions([]);
            setModelsState('fail');
        }
    };

    const retry = () => {
        if (lastQuestion) void send(lastQuestion);
    };

    // One trigger, shown only while the panel is closed. (Chromium's headless
    // screenshot surface can keep the last composited pill for a frame after it
    // unmounts; in a browser the next frame clears it.)
    const trigger = (
        <button
            type="button"
            onClick={() => setOpen(true)}
            aria-label={t('askai.open')}
            title={t('askai.open')}
            className="fixed z-40 end-4 md:end-6 bottom-[calc(4.75rem+env(safe-area-inset-bottom,0px))] md:bottom-6 flex h-12 items-center rounded-full bg-[var(--accent)] px-5 text-sm font-semibold text-[var(--on-accent)] shadow-[var(--shadow-sm)]"
        >
            {t('askai.open')}
        </button>
    );

    if (!open) return trigger;

    return (
        <>
            <div className="fixed inset-0 z-50 flex md:justify-end">
                <div className="absolute inset-0 bg-black/25" onClick={close} aria-hidden />
                <aside
                    role="dialog"
                    aria-label={t('askai.title')}
                    className="relative ms-auto flex h-full w-full flex-col bg-[var(--bg)] md:w-[400px] md:border-s-(length:--hairline) md:border-[var(--border)]"
                >
                    <header className="flex items-center justify-between gap-2 px-4 py-3 border-b-(length:--hairline) border-[var(--border)] shrink-0">
                        <h3 className="text-sm font-semibold">{t('askai.title')}</h3>
                        <div className="flex items-center gap-1">
                            <button
                                type="button"
                                onClick={startNew}
                                className="min-h-9 rounded-lg px-2 text-xs text-[var(--text-muted)] hover:bg-[var(--surface-hover)]"
                            >
                                {t('askai.new')}
                            </button>
                            <button
                                type="button"
                                onClick={() => setSettingsOpen(v => !v)}
                                aria-expanded={settingsOpen}
                                aria-label={t('askai.settings')}
                                className="min-h-9 min-w-9 rounded-lg p-2 text-[var(--text-muted)] hover:bg-[var(--surface-hover)]"
                            >
                                <Gear size={18} />
                            </button>
                            <button
                                type="button"
                                onClick={close}
                                aria-label={t('askai.close')}
                                className="min-h-9 min-w-9 rounded-lg p-2 text-[var(--text-muted)] hover:bg-[var(--surface-hover)]"
                            >
                                <Close size={18} />
                            </button>
                        </div>
                    </header>

                    {settingsOpen && (
                        <div className="shrink-0 space-y-3 border-b-(length:--hairline) border-[var(--border)] px-4 py-3">
                            <div className="space-y-1">
                                <label
                                    className="block text-xs font-medium text-[var(--text-muted)]"
                                    htmlFor="askai-base"
                                >
                                    {t('askai.base_url')}
                                </label>
                                <input
                                    id="askai-base"
                                    value={baseDraft}
                                    onChange={e => setBaseDraft(e.target.value)}
                                    spellCheck={false}
                                    autoCapitalize="off"
                                    className="w-full rounded-lg bg-[var(--field)] px-3 py-2 text-sm border-(length:--hairline) border-[var(--border)]"
                                    placeholder={DEFAULT_ASKAI_BASE}
                                />
                                <div className="flex gap-2 pt-1">
                                    <button
                                        type="button"
                                        onClick={() => setBaseDraft(DEFAULT_ASKAI_BASE)}
                                        className="rounded-md bg-[var(--surface-hover)] px-2 py-1 text-xs text-[var(--text-muted)]"
                                    >
                                        {t('askai.preset_local')}
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => setBaseDraft(CLOUD_ASKAI_BASE)}
                                        className="rounded-md bg-[var(--surface-hover)] px-2 py-1 text-xs text-[var(--text-muted)]"
                                    >
                                        {t('askai.preset_cloud')}
                                    </button>
                                </div>
                            </div>
                            <div className="space-y-1">
                                <label
                                    className="block text-xs font-medium text-[var(--text-muted)]"
                                    htmlFor="askai-token"
                                >
                                    {t('askai.token')}
                                </label>
                                <input
                                    id="askai-token"
                                    type="password"
                                    value={tokenDraft}
                                    onChange={e => setTokenDraft(e.target.value)}
                                    spellCheck={false}
                                    autoCapitalize="off"
                                    autoComplete="off"
                                    className="w-full rounded-lg bg-[var(--field)] px-3 py-2 text-sm border-(length:--hairline) border-[var(--border)]"
                                    placeholder="sk-…"
                                />
                                <p className="text-xs text-[var(--text-muted)]">{t('askai.token_hint')}</p>
                            </div>
                            <div className="space-y-1">
                                <label
                                    className="block text-xs font-medium text-[var(--text-muted)]"
                                    htmlFor="askai-model"
                                >
                                    {t('askai.model')}
                                </label>
                                <input
                                    id="askai-model"
                                    value={modelDraft}
                                    onChange={e => setModelDraft(e.target.value)}
                                    spellCheck={false}
                                    autoCapitalize="off"
                                    className="w-full rounded-lg bg-[var(--field)] px-3 py-2 text-sm border-(length:--hairline) border-[var(--border)]"
                                    placeholder={t('askai.model_hint')}
                                />
                                <div className="flex flex-wrap items-center gap-2 pt-1">
                                    <button
                                        type="button"
                                        onClick={() => void loadModels()}
                                        disabled={modelsState === 'loading'}
                                        className="rounded-md bg-[var(--surface-hover)] px-2 py-1 text-xs text-[var(--text-muted)]"
                                    >
                                        {t('askai.load_models')}
                                    </button>
                                    {modelsState === 'fail' && (
                                        <span className="text-xs text-[var(--danger)]">{t('askai.models_failed')}</span>
                                    )}
                                    {modelOptions.map(option => (
                                        <button
                                            key={option.id}
                                            type="button"
                                            onClick={() => setModelDraft(option.id)}
                                            title={option.id}
                                            className={`rounded-md px-2 py-1 text-xs ${
                                                modelDraft === option.id
                                                    ? 'bg-[var(--accent-subtle)] text-[var(--on-accent-subtle)]'
                                                    : 'bg-[var(--surface-hover)] text-[var(--text-muted)]'
                                            }`}
                                        >
                                            {option.name}
                                        </button>
                                    ))}
                                </div>
                            </div>
                            <div className="flex items-center gap-2">
                                <button type="button" onClick={saveDraft} className="btn-primary btn-sm">
                                    {t('askai.save')}
                                </button>
                                <button
                                    type="button"
                                    onClick={runTest}
                                    disabled={testState === 'testing'}
                                    className="btn-secondary btn-sm"
                                >
                                    {t('askai.test')}
                                </button>
                                {testState === 'ok' && (
                                    <span className="text-xs text-[var(--text-muted)]">{t('askai.test_ok')}</span>
                                )}
                                {testState === 'fail' && (
                                    <span className="text-xs text-[var(--danger)]">{t('askai.test_fail')}</span>
                                )}
                            </div>
                        </div>
                    )}

                    <div ref={scrollRef} className="flex-1 overflow-y-auto px-4 py-3 space-y-3">
                        {messages.length === 0 && !busy && (
                            <div className="space-y-3">
                                <p className="text-sm text-[var(--text-muted)] leading-relaxed">{t('askai.empty')}</p>
                                <div className="flex flex-wrap gap-2">
                                    {[
                                        t('askai.quick_curve'),
                                        t('askai.quick_plan'),
                                        t('askai.quick_doses'),
                                        t('askai.quick_change'),
                                    ].map(prompt => (
                                        <button
                                            key={prompt}
                                            type="button"
                                            onClick={() => void send(prompt)}
                                            className="rounded-full border-(length:--hairline) border-[var(--border)] px-3 py-1.5 text-xs text-[var(--text-muted)] hover:bg-[var(--surface-hover)]"
                                        >
                                            {prompt}
                                        </button>
                                    ))}
                                </div>
                            </div>
                        )}
                        {messages.map((message, index) => (
                            <div
                                key={index}
                                className={`max-w-[92%] break-words rounded-2xl px-3 py-2 text-sm leading-relaxed ${
                                    message.role === 'user'
                                        ? 'ms-auto whitespace-pre-wrap bg-[var(--accent)] text-[var(--on-accent)]'
                                        : 'me-auto bg-[var(--surface)] border-(length:--hairline) border-[var(--border)]'
                                }`}
                            >
                                {message.role === 'assistant' ? <AiMarkdown text={message.content} /> : message.content}
                            </div>
                        ))}
                        {busy && (
                            <div className="me-auto max-w-[92%] break-words rounded-2xl border-(length:--hairline) border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm leading-relaxed">
                                {streaming ? <AiMarkdown text={streaming} /> : t('askai.thinking')}
                            </div>
                        )}
                        {error && (
                            <div className="me-auto max-w-[92%] rounded-2xl border-(length:--hairline) border-[var(--danger)] px-3 py-2 text-xs leading-relaxed text-[var(--danger)]">
                                <p>{error}</p>
                                {lastQuestion && (
                                    <button
                                        type="button"
                                        onClick={retry}
                                        className="mt-1 font-medium underline underline-offset-2"
                                    >
                                        {t('askai.retry')}
                                    </button>
                                )}
                            </div>
                        )}
                    </div>

                    <div className="shrink-0 border-t-(length:--hairline) border-[var(--border)] px-3 pb-[calc(0.75rem+env(safe-area-inset-bottom,0px))] pt-2 space-y-2">
                        <div className="flex items-center justify-between gap-2">
                            <button
                                type="button"
                                onClick={() => {
                                    const next = { ...config, includeContext: !config.includeContext };
                                    applyConfig(next);
                                }}
                                className="rounded-md px-1 py-0.5 text-xs text-[var(--text-muted)] hover:bg-[var(--surface-hover)]"
                                aria-pressed={config.includeContext}
                            >
                                {config.includeContext ? t('askai.context_on') : t('askai.context_off')}
                            </button>
                            <span className="text-[10px] text-[var(--text-muted)]">{t('askai.disclaimer')}</span>
                        </div>
                        <div className="flex items-end gap-2">
                            <textarea
                                ref={inputRef}
                                rows={2}
                                value={input}
                                onChange={e => setInput(e.target.value)}
                                onKeyDown={e => {
                                    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                                        e.preventDefault();
                                        void send();
                                    }
                                }}
                                placeholder={t('askai.placeholder')}
                                className="min-h-11 flex-1 resize-none rounded-xl bg-[var(--field)] px-3 py-2 text-sm border-(length:--hairline) border-[var(--border)]"
                            />
                            {busy ? (
                                <button type="button" onClick={stop} className="btn-secondary btn-sm shrink-0">
                                    {t('askai.stop')}
                                </button>
                            ) : (
                                <button
                                    type="button"
                                    onClick={() => void send()}
                                    disabled={!input.trim()}
                                    className="btn-primary btn-sm shrink-0"
                                >
                                    {t('askai.send')}
                                </button>
                            )}
                        </div>
                    </div>
                </aside>
            </div>
        </>
    );
};

export default AskAiPanel;
