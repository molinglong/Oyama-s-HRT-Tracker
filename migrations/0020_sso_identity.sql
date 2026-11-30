-- SSO identity (aichatt as the identity provider).
--
-- A user created through SSO has no password: password_hash keeps its NOT NULL
-- constraint with a sentinel the login path can never match, and sso_subject
-- carries the identity-provider subject. Existing password accounts keep
-- working untouched; linking is by subject only, never by email (an email can
-- be changed on the provider side).

ALTER TABLE users ADD COLUMN sso_subject TEXT;
ALTER TABLE users ADD COLUMN sso_issuer TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_sso_subject
    ON users(sso_subject)
    WHERE sso_subject IS NOT NULL;