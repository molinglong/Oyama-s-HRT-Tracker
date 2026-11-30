import { b64urlDecode } from './webauthn';

/**
 * SSO 登录码验证（aichatt 作为身份源）。
 *
 * 码的格式与 aichatt 的 lib/home-sso.ts 同一套：`base64url(payload).base64url(hmac)`，
 * HMAC-SHA256、共享密钥、60 秒有效。这里只验签 + 校验 aud/typ/exp，不查库。
 */

export interface SsoCodePayload {
    typ: 'hrt_code';
    sub: string;
    email: string;
    name?: string;
    aud: 'hrt';
    exp: number;
}

function decodePayload(body: string): SsoCodePayload | null {
    try {
        const json = new TextDecoder().decode(b64urlDecode(body));
        return JSON.parse(json) as SsoCodePayload;
    } catch {
        return null;
    }
}

/** 验证登录码；无效/过期一律 null（调用方给 401，不解释细节）。 */
export async function verifySsoCode(secret: string, token: string): Promise<SsoCodePayload | null> {
    if (!secret || !token) return null;
    const [body, sig] = token.split('.');
    if (!body || !sig) return null;

    let ok = false;
    try {
        const key = await crypto.subtle.importKey(
            'raw',
            new TextEncoder().encode(secret),
            { name: 'HMAC', hash: 'SHA-256' },
            false,
            ['verify'],
        );
        ok = await crypto.subtle.verify('HMAC', key, b64urlDecode(sig), new TextEncoder().encode(body));
    } catch {
        return null;
    }
    if (!ok) return null;

    const payload = decodePayload(body);
    if (!payload) return null;
    if (payload.typ !== 'hrt_code' || payload.aud !== 'hrt') return null;
    if (typeof payload.sub !== 'string' || !payload.sub) return null;
    if (typeof payload.email !== 'string' || !payload.email) return null;
    if (typeof payload.exp !== 'number' || payload.exp * 1000 < Date.now()) return null;
    return payload;
}

/** 从邮箱派生一个符合 HRT 用户名规则的候选；不合规则返回空串。 */
export function usernameFromEmail(email: string): string {
    const local = email.split('@')[0] || '';
    const cleaned = local
        .toLowerCase()
        .replace(/[^a-z0-9_-]/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 30);
    return /^[a-zA-Z0-9_-]{3,30}$/.test(cleaned) ? cleaned : '';
}

/** 备用用户名：保证满足 3..30 位规则且几乎不撞名。 */
export function fallbackUsername(subject: string): string {
    const tail = subject.replace(/[^a-zA-Z0-9]/g, '').slice(-8) || crypto.randomUUID().slice(0, 8);
    return `aichatt-${tail}`.slice(0, 30);
}