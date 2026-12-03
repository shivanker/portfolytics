# Security

Portfolytics stores people's financial records, encrypted with a key only they can unlock.
Reports of anything that weakens that are welcome.

## Reporting a vulnerability

Report it privately through GitHub: on this repository's **Security** tab, choose
**Report a vulnerability**. Please do not open a public issue for a security problem, and do
not include real account data in a report; a description or a synthetic example is enough.

You should get an answer within a week. This is a personal project maintained in spare time,
so fixes are best effort; a report with a clear description of the situation in which
something goes wrong is the fastest route to one.

## What is in scope

- Anything that lets one user read or change another user's data, or lets someone who can
  read the database or the logs read a user's private data. `docs/PRIVACY_MODEL.md` says
  exactly what is encrypted, what stays in plaintext, and why.
- Sign-in, sessions, the key ceremony, and recovery.
- A statement or other upload that makes the importer write something the file does not say,
  or that takes the service down.
- Private data leaving the host. Only tickers, ISIN or FIGI identifiers, currency codes, and
  date ranges are meant to be sent to market-data providers.

## What the design does not protect against

It is not zero-knowledge. The server decrypts a user's data in memory while it handles that
user's signed-in requests, so whoever controls a deployment could ship code that captures it
then. `docs/PRIVACY_MODEL.md` "What it does not give" states this and the other limits. If
you run your own deployment, you are that operator.
