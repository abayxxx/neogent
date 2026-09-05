# Phase Execution Rule

Each implementation phase must finish with real harness evidence before the next phase begins.

- Start each behavioral task with a failing test or failing manual proof on the real surface.
- Unit tests may lock pure logic, but they never complete a phase by themselves.
- Phase completion requires the matching harness:
  - HTTP and API work uses a live neogent server on an ephemeral port with real HTTP requests.
  - Browser work uses Playwright against the running app.
  - Git and worktree work uses real temporary repositories and real `git` commands.
  - CLI and runner work uses real spawned processes with bounded environments.
- Mock-only evidence is not accepted. Doubles are allowed only at paid or third-party boundaries, and they must preserve the real application process plus the real wire protocol end to end.
- Do not leave a started phase with an implementation, test, or QA gap. Continue through diagnostics, build, tests, and harness verification unless a true blocker appears.
- A true blocker is limited to missing credentials, missing approval for an external or destructive action, unavailable third-party authorization, or a user-only product decision.

Manual approval remains the default. Existing pull requests stay read-only and may receive summaries only.
