# Session queue

"Is this thread working, queued or forgotten?" Run `ravi sessions queue` (or `--json`) from the thread itself: without a session it highlights the one you are in. `ravi sessions queue <session>` shows only that one. The first line is the pool. Each line after it is one session, with activity and requests said separately, for example: `running (tool Bash) for 2m`; `idle; 1 saved request waiting for 6m (no_slot), #2 of the eligible background requests in the next resume pass (1 ahead)`; `idle; waiting for 12m (ci filipexyz/ravi#1383)`; `idle; 1 being resumed or with an uncertain outcome`; `activity unknown (runtime host did not answer within 3000 ms)`. The place is pass order within the same lane, not a time estimate: an interactive refusal in the pass blocks both lanes.

- `queued (no_slot)` with a place: a saved capacity refusal. The daemon resumes it by itself, oldest first, every 60 s, within 4 h. `ravi sessions retained list` shows the saved item; `ravi sessions retained resume <item> --execute` requeues it by hand.
- `queued (no_slot)` without a place: a start waiting in the pool right now; it either starts or becomes a saved refusal.
- `queued (no_credential)`: every credential of its pool is exhausted or cooling down. Check `ravi runtime credentials list`; it resumes by itself when one is usable (4 h limit).
- `queued (behind_own_turn)`: messages held for a live session between turns; usually seconds.
- `waiting (...)`: not a capacity problem. Someone has to act (the parent, a reviewer, the owner) or CI has to finish.
- `live state unknown: ...`: the runtime host did not answer within 3 s (daemon down, restarting or saturated). Saved refusals and waits are still shown; running and credential waits are not. Check `ravi daemon status` before concluding anything is idle.

`ravi sessions threads` shows the same state in brackets at the end of each open thread.
