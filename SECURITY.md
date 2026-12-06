# Security policy

## Reporting a vulnerability

Please report security issues privately. Do not open a public issue or pull
request for a vulnerability.

- Email **contact@stallco.de** with the subject line "Security report".
- Or use GitHub's "Report a vulnerability" button on this repository's Security
  tab, if it is enabled.

Include what you found, how to reproduce it, and what an attacker could do with
it. You will get an acknowledgement, and a fix or a decision, as soon as the
operator can manage; this is a one-person project.

## Scope

In scope: this source code and the hosted service at `https://stallco.de`.

When testing the hosted service, please:

- use only accounts and pages you created yourself;
- do not access, change, or delete other vendors' data;
- do not run load tests, denial-of-service tests, or automated scanners that
  generate significant traffic;
- do not send unsolicited email through the service.

Out of scope: social engineering, physical attacks, and findings in third-party
services (Cloudflare, Stripe, Resend, Grafana) that are not caused by this code.

## Supported versions

Only the latest `main`.

The current security posture and past audits are described in
[`docs/security.md`](docs/security.md).
