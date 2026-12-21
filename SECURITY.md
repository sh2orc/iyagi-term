# Security policy

## Supported versions

Only the latest release receives security fixes. Update before reporting, in case the
problem is already gone.

## Reporting a vulnerability

Use GitHub private vulnerability reporting: **Security** tab → **Report a vulnerability**.
Please do not open a public issue for an unpatched problem.

We will acknowledge as soon as we can and tell you when a fix is released, so that a
report can be published together with it.

## Scope

In scope:

- the IYAGI Term app and its daemon (`iyagi-termd`),
- remote pairing and the connection between the app and the daemon,
- Auto Input: what an AI-written rule may type into a terminal and what it blocks.

Out of scope:

- anything that needs the credentials of someone's own GitHub or npm account,
- problems in the agent CLIs (Claude Code, Codex, Kimi, OpenCode) themselves; report
  those to their vendors,
- findings that need physical access to an unlocked machine or an administrator
  account on it.

## Good-faith research

We will not pursue legal action against research that stays on your own machine or a
machine you are allowed to test, reports privately first and avoids exposing other
people's data.
