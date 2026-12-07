# Security Policy

## Production Deployment Checklist

Before exposing Lingo AI to the public internet, always:

1. **Enable strict startup guard**: set `STRICT_PROD_GUARD=true` and `NODE_ENV=production`.
2. **Generate independent high-entropy secrets** (never reuse defaults or share secrets across roles):
   - `JWT_SECRET` (32+ random bytes)
   - `PASSCODE_SIGN_SECRET` (32+ random bytes)
   - `ADMIN_SESSION_SECRET` (32+ random bytes)
   - `CONFIG_MASTER_KEY` (`openssl rand -base64 32`)
   - `ADMIN_BOOTSTRAP_PASSWORD` (strong initial password; immediately bind TOTP MFA on first login)
3. **Configure an isolated preview origin**: set `PREVIEW_ORIGIN` to a dedicated HTTPS hostname distinct from `APP_ORIGIN` and `ADMIN_ORIGIN` (e.g. `https://preview.example.com` vs `https://app.example.com`). Public non-passcode prototypes run cookieless on `PREVIEW_ORIGIN`, while passcode-protected prototypes and admin safe previews remain isolated in opaque sandboxes on `APP_ORIGIN`.
4. **Never commit `.env`, `data/`, SQLite files, or `*.pem`/`*.key`**.

## Reporting a Vulnerability

If you discover a security vulnerability in Lingo AI, please **do not** open a public issue with exploit details. Instead, open a private security advisory on GitHub (`Security → Advisories → Report a vulnerability`) or contact the repository maintainer directly. We aim to acknowledge reports within 48 hours.
