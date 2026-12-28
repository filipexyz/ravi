# Why Ravi Pages CLI Read

Agents publish Pages privately by default and then receive the same links back
in chat. A browser cannot follow a private link without a Console login, and
asking the operator to paste content defeats the point of publishing.

Console already resolves hosts, checks viewer access and stores the bytes, so
reading through Console keeps one access rule for browsers and agents and keeps
private bytes behind the Console auth boundary. Static extraction covers the
pages agents usually publish (HTML reports, Markdown) without paying for a
browser; script-driven data pages are flagged with `renderSuggested` for a
later rendered read.

The extractor and neutralization are meant to be shared with the Pages memory
design so both surfaces see a Page the same way.
