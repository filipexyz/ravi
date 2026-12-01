---
id: sessions/thread-send-receipt/why
title: "A thread-send Always Says What Happened — Why"
kind: capability
domain: sessions
capability: thread-send-receipt
status: active
normative: false
---

# Why thread-send Needs a Receipt

On the night of 30/11 to 01/12 the session of the WhatsApp native channel sent instructions to its threads
under load (load 29 to 52 on 8 cores). Three times it could not tell what happened: a send inside a compound
command became a detached job whose log kept only the first command's output, so nothing said whether the
instruction was queued (01/12 02:15Z, `whatsapp-native-channel-t-1796089180376999`); a send answered
`500 TIMEOUT` with no word on whether the message had been stored (`4cfa9823-f2ce-49f9-b46d-de38bdcda451`);
and a reading of that thread's history reported empty by the sender (not reproduced later: the same read
returned the thread's messages). The thread's history read afterwards holds no copy of the first send between
02:10Z and the second one marked "REENVIO" (02:22Z), so the sender had to send it again.

Repeating blind risks two instructions in the queue (an old message reverting the new one already happened on
29/11, #1089); not repeating risks a thread without the order. The fix is to make the repeat safe and to
say the outcome on every send, so the sender never has to guess.
