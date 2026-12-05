# Why

On 2026-12-05 the operator said he could not tell whether threads were waiting in a queue. The queue already existed and was durable: in the 24 h up to 13:07Z, 1,484 background start attempts were refused for capacity across 221 sessions and 317 requests were saved (208 later resumed, 109 superseded by another turn, 0 expired). Its truth was spread over places no reader joined (the host's memory, the local inbox, the credential waiter, messages held behind a turn, the thread wait). A waiting thread looked the same as a forgotten one.

This capability is the read-only first step: one derived record, no new store, nothing that changes what runs. Activity and requests are separate because one session can be working, have messages behind its own turn and have a saved request at the same time; a single state would hide what the operator wants to see. Places are counted only among requests the next pass would try, in its own lane, because a claimed, expired or superseded request is not in line. Only measured values are shown: an independent review of the design (05/12) showed that a "threads wait 3x longer" figure mixed resumed and discarded requests (1.02x among resumed ones), so the product makes no such claim and no forecast.

The live part is asked of the runtime host because it lives in memory there; a host that does not answer is reported as unknown, because "idle" would be the same false reassurance the operator complained about. Names are in English by the operator's rule (2026-12-05 13:13Z), and the session is optional by his rule of 13:15Z.

Changing the order (priority) comes later; its design was returned for rework by that review (research/2026-12-05-prioridade-de-sessoes.md).
