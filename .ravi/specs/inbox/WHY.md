# Why an inbox read preserves a pause

A source event can arrive more than once. The inbox uses the source identity to keep one local receipt, and records lifecycle changes separately so a reader can tell what happened to it.

A snooze records an operator's decision to wait. Reading a receipt used to change its status to seen and erase its wake time. For a retained request, this put the item back into the runnable set. A read must respect a concurrent pause or terminal transition as well as one visible at the start of inspection.
