# Why

On 2026-12-05 the operator said he could not tell whether threads were waiting in a queue. In the 24 h up to 13:15Z, 1,484 background starts were refused for capacity across 221 sessions; 317 requests were saved and resumed oldest first, with a p90 wait of 13 minutes, and thread requests waited about three times longer than other sessions. The queue already existed and was durable, but its truth was spread over five places (pool memory, local inbox, credential waiter, messages held behind a turn, thread wait) and no reader joined them. A thread waiting for a slot looked the same as a thread nobody would ever run.

This capability is the read-only first step: one derived state, no new store, nothing that changes what runs. Changing the order (priority) comes later and is designed in research/2026-12-05-prioridade-de-sessoes.md. The live part is asked of the runtime host because it lives in memory there; a host that does not answer is reported as unknown, because "idle" would be the same false reassurance the operator complained about.

Names are in English by the operator's rule (2026-12-05 13:13Z): commands, values and text of the product are English.
