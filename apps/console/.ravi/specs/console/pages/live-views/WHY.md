---
id: console/pages/live-views
mode: why
---

# Why live views work this way

- **A hint, not data.** The Worker is outside the Console's authorization. If it carried rows it would need the policy of every view; a notice that only says "changed" keeps one place that decides who sees what (`viewPolicySql`) and makes the Worker replaceable.
- **The Page names a view.** A base id supplied by the Page would be a way to ask about a base the person has no view on. The base comes out of the view the person can read.
- **`open` is `exec`'s admission, not a copy.** Two admission paths drift. Running the same function means a release, a site, a session and a view are accepted or refused together for a read and for a socket.
- **After the commit, best effort, 500 ms.** A notice before the commit could tell a Page to read a state that is not there yet; a notice that can fail a write would couple the Console's writes to a Worker. The Console has no `after()`, so the post is awaited for a short, fixed time; the Page's poll is the safety net.
- **One per transaction.** A batch of 500 rows must not wake every socket 500 times; the Worker coalesces further.
- **Revocation is a Console act.** Pages sessions have a fixed expiry and nothing revoked them when a member left, so a removed person kept a working session and, with a socket, a stream of "changed". The revoke goes in the membership transaction (so it can not be missed) and the Worker is told after the commit (so a Worker outage can not undo a removal).
- **The accepted leak.** A notice per base tells a person with a socket on one view when rows they can not see change. Within an organization this is low risk; a per-view notice is the answer for a view with a row filter, which is why `open` reports `rowFiltered`.
