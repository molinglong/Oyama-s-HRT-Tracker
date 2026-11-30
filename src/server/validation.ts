import type { Env } from './env';

export const USERNAME_REGEX = /^[a-zA-Z0-9_-]{3,30}$/;
export const MAX_PASSWORD_LENGTH = 128;

const RESERVED_USERNAMES = new Set([
    'admin',
    'administrator',
    'root',
    'system',
    'sysadmin',
    'mod',
    'moderator',
    'support',
    'help',
    'staff',
    'owner',
    'official',
    'oauth',
    'api',
    'www',
    'me',
    'user',
    'users',
    'security',
    'null',
    'undefined',
]);

export function validateUsername(username: string): boolean {
    return USERNAME_REGEX.test(username) && !RESERVED_USERNAMES.has(username.toLowerCase());
}

export function reservedForAdmin(env: Env, username: string): boolean {
    const admin = env.ADMIN_USERNAME;
    return !!admin && admin.length > 0 && username.toLowerCase() === admin.toLowerCase();
}

export function validatePassword(password: unknown): { valid: boolean; error?: string } {
    if (typeof password !== 'string') return { valid: false, error: 'Password must be a string' };
    if (password.length <= 6)
        return { valid: false, error: 'Password must be longer than 6 characters' };
    return { valid: true };
}
