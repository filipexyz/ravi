---
id: console/meetings
title: "Cloud meeting bots: Why"
kind: feature
domain: console
capability: meetings
owners:
  - ravi-console
status: draft
---

# Cloud meeting bots / WHY

The OSS already joins Google Meet with a local Chrome (`ravi meetings join
--local`), which needs a browser, a signed-in profile and a machine that stays
on. Luís asked on 2026-10-13 for Ravi to join calls "through the Console, but
commanded by the OSS", starting with Google Meet only, and made the cloud the
default join.

A vendor bot (Recall.ai) was chosen over running our own headless Chrome in the
cloud: joining Meet reliably, capturing audio and diarizing speakers is the hard
part, and the Console runs on Vercel functions that cannot host a long-lived
browser. The vendor stays behind `recall.ts` and `transcript.ts`, so the OSS
contract does not change if the bot is replaced.

Media stays with the vendor for its retention window and is downloaded by the
local Ravi, which keeps the Console free of recordings and keeps Ravi
local-first. Existing CLI scopes are reused so no daemon needs a new login.

Since 2026-10 the Console keeps the transcript of each call in the
organization's Knowledge (when the organization uses it) for 12 months by
default, configurable per project, and the bot says so when it joins (decision
D2). Media still stays with the vendor and expires; the transcript is what a
team looks things up in, and it can be deleted on request.
