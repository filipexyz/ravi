# Why

## Why one door

Permission is computed in more than twenty files (51 decision points, 11 readers of chat grants, about 24 of tags).
The same question gets slightly different answers depending on who asks, and that is how the client incidents of
November and December happened (a revoke that widened access, a tag that did nothing on a pending contact, a
sandbox nobody chose). A single interface makes "what may this person do here?" one answer that can be explained.

## Why local first, and why an interface

The Console will become the only source of permission, but not yet (Luís, 03/12 18:53Z). Putting the decision behind
`PermissionSource` now means the later switch is a new implementation, not a rewrite of every caller.

## Why it fails closed

An empty list on a failed read looks exactly like "this person may do nothing", and the code that reads zero as
"nothing to protect" has already caused a false alarm (02/12, the permission-owner tag that was never gone). A failed
read is an error with a code, never a value.
