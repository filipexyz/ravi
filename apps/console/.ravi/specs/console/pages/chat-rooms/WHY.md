---
id: console/pages/chat-rooms
mode: why
---

# Why Page chat rooms work this way

- **A cloud agent in the Console, not the installation's Ravi.** Every org gets a working chat without a running daemon, Ravi controls cost and metering, and the installation's Ravi stays reachable through `ask_ravi` when the site names one.
- **It acts as the speaker.** In a shared room people with different rights talk to the same agent. Running every tool as the person who called it, with their Pages session, means the agent can never show or change more than that person could.
- **Data by reference in shared rooms.** A `view` block makes each browser fetch rows with its own rights, so one person's answer never leaks rows to another reader of the room.
- **Writes wait for a click from the caller.** A model can be talked into anything; a confirmation card with the validated change, decided only by the person, is the boundary. The stored status, not the hook payload, decides.
- **Console tables are the record; the Durable Object only fans out.** Losing a socket or a Worker never loses a message; panels catch up by `seq`.
- **One workflow per turn.** Waiting for a confirmation or for the installation's Ravi can take minutes; a durable workflow survives function timeouts without polling.
- **Base projection, read-only.** People and agents already search, chart and build pages over Bases; a copy of shared conversations there costs nothing new. Private rooms stay out because a Base is read by the whole project.
