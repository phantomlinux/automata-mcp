# Security policy

## Supported versions

Security fixes go into the latest release only. The `1` and `latest` image tags
point to it, and the hosted service at `mcp.getautomata.app` is kept up to date
by us. If you self-host, update to the latest release before reporting an issue.

## Reporting a vulnerability

Please do not open a public issue or pull request for a vulnerability.

Report it privately through <https://www.getautomata.app/contact> and say that it
is a security report. Include:

- the version or commit, and whether it is the hosted service or self-hosted;
- what an attacker can do, and what access they need first;
- the steps to reproduce it.

Leave out real credentials, connector tokens, and other people's messages or
data. If a connector token may have leaked, rotate or revoke it on the
connection's dashboard first.

Please test only against your own account or your own deployment.
