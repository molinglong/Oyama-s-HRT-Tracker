import React from 'react';

/**
 * A deliberately small Markdown renderer for AI answers: bold, inline code,
 * headings, ordered/unordered lists, quotes and fenced code. Everything is
 * built as React nodes — no HTML string ever reaches the DOM — so a hostile
 * answer cannot inject markup.
 */
const INLINE_RE = /(\*\*[^*\n]+\*\*|`[^`\n]+`)/g;

function renderInline(text: string, keyBase: string): React.ReactNode[] {
    const out: React.ReactNode[] = [];
    let last = 0;
    let match: RegExpExecArray | null;
    INLINE_RE.lastIndex = 0;
    while ((match = INLINE_RE.exec(text)) !== null) {
        if (match.index > last) out.push(text.slice(last, match.index));
        const token = match[0];
        const key = `${keyBase}-${match.index}`;
        if (token.startsWith('**')) {
            out.push(
                <strong key={key} className="font-semibold">
                    {token.slice(2, -2)}
                </strong>,
            );
        } else {
            out.push(
                <code key={key} className="rounded bg-[var(--surface-hover)] px-1 py-0.5 font-mono text-[0.9em]">
                    {token.slice(1, -1)}
                </code>,
            );
        }
        last = match.index + token.length;
    }
    if (last < text.length) out.push(text.slice(last));
    return out;
}

type Block =
    | { kind: 'p'; lines: string[] }
    | { kind: 'ul'; items: string[] }
    | { kind: 'ol'; items: string[] }
    | { kind: 'h'; level: number; text: string }
    | { kind: 'quote'; lines: string[] }
    | { kind: 'code'; text: string };

const parseBlocks = (source: string): Block[] => {
    const blocks: Block[] = [];
    const lines = source.split('\n');
    let i = 0;
    while (i < lines.length) {
        const line = lines[i];
        const trimmed = line.trim();
        if (trimmed === '') {
            i += 1;
            continue;
        }
        if (trimmed.startsWith('```')) {
            const code: string[] = [];
            i += 1;
            while (i < lines.length && !lines[i].trim().startsWith('```')) {
                code.push(lines[i]);
                i += 1;
            }
            i += 1; // closing fence
            blocks.push({ kind: 'code', text: code.join('\n') });
            continue;
        }
        const heading = /^(#{1,4})\s+(.*)$/.exec(trimmed);
        if (heading) {
            blocks.push({ kind: 'h', level: heading[1].length, text: heading[2] });
            i += 1;
            continue;
        }
        if (/^[-*]\s+/.test(trimmed)) {
            const items: string[] = [];
            while (i < lines.length && /^[-*]\s+/.test(lines[i].trim())) {
                items.push(lines[i].trim().replace(/^[-*]\s+/, ''));
                i += 1;
            }
            blocks.push({ kind: 'ul', items });
            continue;
        }
        if (/^\d+[.)]\s+/.test(trimmed)) {
            const items: string[] = [];
            while (i < lines.length && /^\d+[.)]\s+/.test(lines[i].trim())) {
                items.push(lines[i].trim().replace(/^\d+[.)]\s+/, ''));
                i += 1;
            }
            blocks.push({ kind: 'ol', items });
            continue;
        }
        if (trimmed.startsWith('>')) {
            const quoted: string[] = [];
            while (i < lines.length && lines[i].trim().startsWith('>')) {
                quoted.push(lines[i].trim().replace(/^>\s?/, ''));
                i += 1;
            }
            blocks.push({ kind: 'quote', lines: quoted });
            continue;
        }
        const paragraph: string[] = [];
        while (
            i < lines.length &&
            lines[i].trim() !== '' &&
            !/^(#{1,4}\s|[-*]\s|\d+[.)]\s|>|```)/.test(lines[i].trim())
        ) {
            paragraph.push(lines[i]);
            i += 1;
        }
        blocks.push({ kind: 'p', lines: paragraph });
    }
    return blocks;
};

const AiMarkdown: React.FC<{ text: string }> = ({ text }) => {
    const blocks = parseBlocks(text);
    return (
        <>
            {blocks.map((block, index) => {
                const key = `b${index}`;
                if (block.kind === 'code') {
                    return (
                        <pre
                            key={key}
                            className="my-1 overflow-x-auto rounded-lg bg-[var(--surface-hover)] p-2 font-mono text-[0.85em] leading-relaxed"
                        >
                            <code>{block.text}</code>
                        </pre>
                    );
                }
                if (block.kind === 'h') {
                    return (
                        <p key={key} className="mt-2 mb-1 font-semibold">
                            {renderInline(block.text, key)}
                        </p>
                    );
                }
                if (block.kind === 'ul' || block.kind === 'ol') {
                    const List = block.kind === 'ul' ? 'ul' : 'ol';
                    return (
                        <List
                            key={key}
                            className={`my-1 space-y-0.5 ps-5 ${block.kind === 'ul' ? 'list-disc' : 'list-decimal'}`}
                        >
                            {block.items.map((item, itemIndex) => (
                                <li key={`${key}-${itemIndex}`}>{renderInline(item, `${key}-${itemIndex}`)}</li>
                            ))}
                        </List>
                    );
                }
                if (block.kind === 'quote') {
                    return (
                        <blockquote key={key} className="my-1 border-s-2 border-[var(--border)] ps-2 opacity-80">
                            {renderInline(block.lines.join(' '), key)}
                        </blockquote>
                    );
                }
                return (
                    <p key={key} className="whitespace-pre-wrap">
                        {renderInline(block.lines.join('\n'), key)}
                    </p>
                );
            })}
        </>
    );
};

export default AiMarkdown;
