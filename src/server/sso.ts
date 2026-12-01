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

/**
 * 自动授权绑定码：HRT → aichatt 的回执。
 *
 * 哨兵账号（纯 SSO 建户）每次 SSO 登录轮换一个新哨兵密码，签进这个码，
 * HRT 前端转发给 aichatt 的 /api/hrt/sso-bind 落库——之后 aichatt 的 AI
 * 链路拿它当普通密码凭据登录本实例。真实密码账号不签（密码永不回传）。
 */
export interface SsoBindCodePayload {
    typ: 'hrt_bind_code';
    sub: string;
    username: string;
    password: string;
    /** HRT 实例地址（aichatt 服务端访问用）。 */
    hb: string;
    aud: 'hrt';
    exp: number;
}

const BIND_CODE_TTL_S = 60;

function b64urlEncode(bytes: Uint8Array): string {
    let bin = '';
    for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** 签发绑定码；与登录码同一共享密钥、同一 `body.sig` 格式，60 秒有效。 */
export async function signSsoBindCode(
    secret: string,
    input: { sub: string; username: string; password: string; hb: string },
): Promise<string> {
    const payload: SsoBindCodePayload = {
        typ: 'hrt_bind_code',
        sub: input.sub,
        username: input.username,
        password: input.password,
        hb: input.hb,
        aud: 'hrt',
        exp: Math.floor(Date.now() / 1000) + BIND_CODE_TTL_S,
    };
    const body = b64urlEncode(new TextEncoder().encode(JSON.stringify(payload)));
    const key = await crypto.subtle.importKey(
        'raw',
        new TextEncoder().encode(secret),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign'],
    );
    const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body));
    return `${body}.${b64urlEncode(new Uint8Array(sig))}`;
}