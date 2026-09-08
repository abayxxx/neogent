# Security policy

## Supported versions

Security fixes are made on the current default branch. This project is pre-1.0; older commits and
unmaintained forks are not supported release lines.

## Reporting a vulnerability

Use the repository host's private security-reporting feature when it is available. This repository
does not currently publish a dedicated security email address, so do not guess an address or send
secrets to an unrelated maintainer account. If no private reporting feature is visible, open a
minimal public issue asking maintainers to provide a private channel. Do not include an exploit,
credential, private repository path, customer data, or other sensitive detail in that issue.

Include the affected revision/version, impact, prerequisites, a minimal reproduction, and a
suggested remediation if known. Allow maintainers reasonable time to validate and fix the issue
before public disclosure.

## Security boundaries

- neogent is a loopback-only, single-user application; it is not a hardened multi-user service.
- Jira Cloud, Bitbucket Cloud, model providers, Codex CLI, and Claude Code remain separate trust and
  billing domains.
- External text and model output are untrusted data. Prompt injection cannot authorize a protected
  action.
- Existing pull requests are permanently read-only. Only branches produced for Jira jobs can be
  pushed or used to create a new pull request.
- Credentials must remain in fixed environment variables or vendor-owned CLI storage. They must not
  enter configuration, browser requests, prompts, job state, logs, screenshots, or test fixtures.
- Generated changes remain untrusted until reviewed. Sandboxing and worktree isolation reduce risk;
  they do not prove generated code is safe.

## If a credential may have leaked

Stop the application, revoke or rotate the affected Jira/Bitbucket token, app password, or model API
key at its provider, and re-authenticate Codex CLI or Claude Code if vendor login material is
affected. Remove the value from shell history, `.env`, logs, screenshots, Git history, CI artifacts,
and local job evidence as applicable. Run `npm run security`, inspect `git diff`, and search the full
repository history before resuming use. Revoking a vendor OAuth grant and revoking a separately
created API key may be distinct operations; follow the provider's current account documentation.
