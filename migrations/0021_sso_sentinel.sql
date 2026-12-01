-- SSO auto-binding (aichatt writes HRT data through a sentinel credential).
--
-- A user created through SSO gets sso_sentinel = 1: its password_hash holds a
-- `!sso:` sentinel the login path can never match, and each SSO sign-in rotates
-- it and hands the fresh value to aichatt inside a signed one-time bind code.
-- Real password accounts (linked later via /api/auth/sso/link) stay 0: their
-- real password is never rotated or sent anywhere — those bind manually.

ALTER TABLE users ADD COLUMN sso_sentinel INTEGER NOT NULL DEFAULT 0;
