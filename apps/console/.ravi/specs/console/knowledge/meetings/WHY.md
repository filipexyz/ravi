---
id: console/knowledge/meetings
title: "Meeting Knowledge Sources: Why"
kind: feature
domain: console
capability: knowledge
feature: meetings
owners:
  - ravi-console
status: draft
---

# Why meeting capture works this way

- **The vendor deletes media after 7 days.** Without a kept transcript a call
  could not be searched, quoted or even read a week later. Keeping it in the
  organization's Knowledge is what makes recorded calls useful as memory.
- **Twelve months, per project, said aloud (decision D2).** People in the call
  hear how long the transcript is kept and that it can be deleted. Projects
  with different sensitivity choose 1 to 36 months. Retention counts from the
  call, not from capture, so a late repair never extends it.
- **Three capture points.** The webhook is the normal path; the read repair
  covers a webhook that failed while someone is looking at the call; the tick
  covers both being missed. Separate idempotency keys keep a finished ready job
  from blocking the repair.
- **Call clock or nothing.** A citation's time must open the call at the right
  moment. When a part has no absolute time the position would be a guess, so
  it is stored as null rather than wrong.
- **Windows of 60-90 s.** Single transcript segments are too short to answer a
  question; whole calls are too long to cite. Windows close at segment
  boundaries so a quote never starts mid-sentence.
- **No raw copy.** The chunks are the transcript, so deleting them on request
  or at retention deletes it everywhere; nothing else needs cleaning up.
- **Speaker names are sanitized, text neutralized, chat and emails dropped.**
  A participant could otherwise inject instructions into an agent's context,
  and chat or emails were never announced as kept.
