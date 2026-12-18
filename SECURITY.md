# Security policy

## Reporting a vulnerability

Please report vulnerabilities privately using GitHub private vulnerability reporting:

https://github.com/benjiidelpech-ctrl/proof-gate/security/advisories/new

Do not open a public issue for a security problem. Include the affected version, what you observed, and steps to reproduce. You will get an acknowledgement and a follow-up in that advisory thread.

## Scope

proof-gate is a local hook script (`scripts/proof-gate.cjs`). It makes no network calls and sends no data. Reports about reading or writing outside the documented state directory, running unexpected commands, or blocking a session in error are in scope.

## Supported versions

Only the latest release receives fixes.

## Support

Bug reports and questions: https://github.com/benjiidelpech-ctrl/proof-gate/issues
