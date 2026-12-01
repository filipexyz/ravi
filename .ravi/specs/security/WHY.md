# Why a security audit

The 01/12/2026 study of other agent harnesses
(`research/2026-12-01-protecao-dados-sensiveis-harnesses.md` in the operator
workspace) found that every one of them says the same thing: guards inside the
agent process are heuristics, and only an OS sandbox contains a shell. OpenClaw
ships `openclaw security audit` with more than 50 posture checks; Hermes has a
`doctor`.

Ravi had pieces of this spread out (`ravi doctor` checks the state dir and NATS,
`ravi tags doctor` lists power, the broker refuses unsafe secret files at read
time) but no single answer to "where can a secret leak on this host today?".
The study's first recommendation was to measure before changing anything:
this command is that measurement, read-only, so it can run anywhere without
risk.

A probe run on 01/12/2026 confirmed the study's main inference: a shell started
by a Claude agent reads `~/.ravi/.env` (byte count read, no content printed).
