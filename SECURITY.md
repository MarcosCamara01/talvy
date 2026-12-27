# Security Policy

## Reporting a vulnerability

Report security issues privately through GitHub Security Advisories:

https://github.com/MarcosCamara01/talvy/security/advisories/new

Do not open public issues or pull requests for undisclosed security vulnerabilities.

Include:

- A clear description of the boundary bypass, leak, or race condition.
- Affected package(s), version or commit SHA, and adapter (Drizzle dialect, Prisma, HTTP, Next.js, MCP, or browser client).
- Minimal reproduction steps or a failing test case.

We aim to acknowledge reports within 72 hours and coordinate a fix before public disclosure.

## Security model and scope

Talvy is designed to fail closed at every data and action boundary:

- **Explicit field allowlists (`expose`).** Unlisted columns must never be projected, filtered, sorted, aggregated, or returned.
- **Tenant and user isolation (`scope`).** Row-level access checks must apply consistently across reads, relations, aggregates, and actions.
- **Two-tier write safety.** Irreversible actions must require a server-bound, single-use human confirmation tied to the original tenant, user, session, and approved state. Browser automation and WebMCP-marked requests must not bypass confirmation on the server.
- **Fail-closed discovery.** Session-protected discovery routes (`/.well-known/talvy.json`, `/llms.txt`, and Markdown negotiation) must not disclose entity names, fields, or actions to unauthenticated callers by default.

See [docs/multi-tenant-security.md](docs/multi-tenant-security.md) for the full threat model and deployment guidance.

## Out of scope

- Authentication, session signing, and CSRF/cookie setup inside the host application's `getContext` callback.
- Misconfigurations where an application explicitly opts out of `scope`, disables `requireAuthForCatalog`, or enables `inline-confirm` without server-side approval checks.
