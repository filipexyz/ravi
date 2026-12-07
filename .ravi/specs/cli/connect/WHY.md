# One-step provider connect / WHY

On 07/12/2026 the operator asked how to connect Claude "via terminal" with a
code starting with `sk-ant-`. The correct answer took five steps and three
technical choices (auth method by prefix, the variable name, the full
`runtime credentials add` flag set) plus a daemon restart, with no proof that
the code worked. The operator's verdict: "too hard for a layperson, or even for
me, without an agent orchestrating". `ravi connect claude` folds those steps
into one command that proves the code before saving it and needs no restart.
