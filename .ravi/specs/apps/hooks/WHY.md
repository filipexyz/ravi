# App Hooks on the Turn / WHY

An app installed on an agent could not put information in a turn: rules that depend on live context (who speaks, in
which chat, what is open in the customer's system) fit only in a static `AGENTS.md` or in the core. The prompt hook lets
the app write those rules from code and live state, per turn, in any context where it is on.

The operator decided (02/12/2026, 17:44Z) that apps are trusted and may inject anything, external contacts included;
the rules live in the app. The core therefore does not filter the text. It only bounds time and size so a hook never
takes a turn down, marks the real blocks with a per-turn nonce (8 random bytes, never sent to the app nor shown before the turn) so a
person or an app cannot impersonate a block or close one early, and keeps every
block in the trace so the operator can see what the app did.

Switching a hook on hands every conversation of that agent to the app's code, so it is the operator's call: the
terminal applies it, a turn asks the owner. Switching a prompt hook off only takes power away and applies at once; a
tool-before hook may be the thing blocking calls, so from a turn switching it off is the owner's call too.

The operator also asked (02/12/2026, 17:47Z) that apps see tool calls. `toolBefore` lets the app keep a rule at the
point where the agent acts, not only in the text it reads. A changed input goes through every Ravi guard again, so an
app can narrow or fix a call but never widen what the agent may do: the app is trusted with rules, not with power.
