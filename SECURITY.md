# Security policy

## Supported versions

Security fixes go into the latest release on npm. Before 1.0 there are no maintenance branches, so a fix comes out as
a patch of the latest minor version.

## Reporting a vulnerability

Report it privately through
[GitHub's private vulnerability reporting](https://github.com/Huldoser/code-inventory/security/advisories/new), not
in a public issue. Say which version is affected and how to reproduce it; a small project that triggers it helps most.

code-inventory reads the source and configuration files it scans and never runs them; `--changed-since` only runs
`git` to read the diff. A scanned project that makes a scan run its code or another command, write a file other than
the requested output, overwrite an existing file, or reach the network is a vulnerability, and so is a problem in a
dependency that a scan exposes. A wrong count, path or diagnostic is a bug; report it with the
[issue form](https://github.com/Huldoser/code-inventory/issues/new?template=scan-result-wrong.yml) instead.

You get a first reply within 14 days. Once the problem is confirmed, the fix is released as soon as it is ready, with a
GitHub security advisory that credits you unless you prefer not to be named.
