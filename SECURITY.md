# Security policy

## Supported versions

Only the latest release and `main` receive fixes.

## Reporting a vulnerability

Please report privately through **[GitHub's private vulnerability reporting](../../security/advisories/new)**
(Security tab, then "Report a vulnerability"). Do not open a public issue for security problems.

Include what you found, how to reproduce it, and the impact you expect. You will get an acknowledgement
within a week; fixes are released as soon as they are verified, and you are credited in the advisory
unless you ask otherwise.

## Scope

quota-checker holds OAuth refresh tokens and API keys for your own accounts in its state directory
(0700/0600) and serves quota data to your tailnet. Reports about credential handling, the tailnet
authorizer, request parsing or anything that lets a non-allowed peer read data are in scope. Provider
API behaviour belongs to the providers.
