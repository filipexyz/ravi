---
id: console/modules
mode: why
---

# Why

Luís decided on 19/11/2026 that the Console becomes MIT, lives in the Ravi
repository and runs standalone, organized as composable modules. The study of
that date measured the code: with one exception every foreign key already
points from cloud tables to open tables, and the open code depends on cloud
code in a handful of places, mostly billing. Without a declared contract that
coupling is invisible and grows back after each cut.

The manifests come first and change no behavior. They let CI fail when a new
table, cron, feature key or connector has no owner, and they print the
remaining open-to-cloud coupling on every run, so each later cut (billing out
of the core, then the other cloud areas) can be proved by a report going to
zero and then becoming an error.

Composition happens at build time per distribution because the Console is a
Next app: composing at runtime would need a rebuild anyway, and runtime
extension already exists through Ravi Apps and Ravi Pages.

The usage ledger is open although the plan listed `usage_events` under the
cloud metrics module. The code showed why that would not work: page chat uses
the ledger as its own state (start markers, open conversations, spend), and
those ceilings protect a self-hosted installation from its own model costs as
much as they protect the cloud. Moving the ledger behind billing would have
left the open distribution with uncapped voice chat. Writing still goes
through the `usage.recorded` event, as the plan asked, so the modules that
meter do not depend on the ledger.

The contract reads the code with the TypeScript parser, not with text patterns.
It is the only guard that stops open code from reaching cloud code, and the
cut of each cloud module is declared done by this guard going from report to
error. A pattern reader has to guess where comments, strings and regex
literals start and end, and each wrong guess hides code from it: a `//` in a
regex literal read as a comment hid the rest of the line, and a JSX attribute
string that spans lines was read as ending at the break. Nothing in the tree
did that at the time, which is why it was safe to find out, not a reason to
keep the scanner. The parser also lets the guard follow a table through an
alias, a destructuring or a direct import of its constant, which the pattern
`schema.<table>` never saw.

A key written out is read through anything called `schema`, not only through
the import of it: a parameter, a field, a barrel or an injected dependency can
carry the database schema, the reader cannot follow it there, and the key has
to be exactly a table constant, so the only false alarm is a local object that
holds a key spelled like one. A computed key is the opposite case: it is read
only through the real schema, because a validation schema indexed by a variable
must not fail the check, and a failing guard that cries wolf gets switched off.

Raw SQL has no grammar here, so it is read by the keyword that precedes a table
name (`from`, `join`, `into`, `truncate`, `update ... set`) and only where the
text is a statement: `from` and `into` are ordinary words, and a sentence that
mentions a table (an error message, a test title, a description of an
operation) is not a use of it. A `sql` template is SQL by declaration; any other
string needs the verb of a statement in front of the keyword.

What the readers cannot follow, they report instead of skipping (a `pgTable`
they cannot read, a computed key on the schema object, the schema object handed
on whole, a file that does not parse), and what they skip on purpose is listed
under "Not covered" in the SPEC.
