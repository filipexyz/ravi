# Request a credential by link

From a private conversation that is not Slack (WhatsApp DM, for example), with
the owner of this installation (the account of `ravi login`) as the verified
sender of the turn. The agent
needs `mutate:credentials.requests:<target>`; that person needs
`mutate:credentials.secrets:<target>` and a Console account linked to this
conversation (`ravi link`). The command never grants permission.

```bash
ravi credentials request connection:omie:convit-pedidos --reason "Ler pedidos do Omie" --label "Convit pedidos" --backend keychain --json
ravi credentials request connection:omie:convit-pedidos --reason "Ler pedidos do Omie" --label "Convit pedidos" --backend keychain --json --execute
```

The answer has `delivery: "link"`, a `url` and a `keyFingerprint`. Send the link
and the fingerprint in the reply (the page shows the same one; if it differs,
the person types nothing) and never ask for the value. After the person says they sent it:

```bash
ravi credentials request-status connection:omie:convit-pedidos <requestId> --json
```

Only the same agent and session that asked can read the status. The answer is
the status only, never a receipt. `stored` means the value is in the backend;
`open` means not sent yet; `expired` after ten minutes (ask again); `pending`
means the write started and is not confirmed yet: do not ask for the value
again, read the status again in a moment.

## A request that stays `pending`

The store could not confirm whether the value was written
(`INTAKE_RECONCILIATION_REQUIRED` on the read that held it). The target stays
blocked and nothing retries the write. As with the Slack modal, the operator
reconciles it before another request for the same target: inspect
`credential_intake_requests` and `credential_intake_audit` for states only and
check the destination with `ravi credentials connections show` (`connection:`)
or the env file (`env:`), never dumping a secret store. Never retry a write
blindly when its outcome is unknown.

## Refusals

- `INTAKE_PRIVATE_CHAT_REQUIRED`: the turn is in a group. Ask in a private conversation.
- `INTAKE_RECIPIENT_DENIED`: the turn is not the owner's own (another person, a relay, a forwarded request, a routine), or the owner or the agent lacks the capability, also when it was revoked before the value was stored. Nothing is stored; ask again after fixing the permission.
- `INTAKE_EXPIRED`: the value was read after the ten minutes. Ask again.
- `INTAKE_RECIPIENT_NOT_OWNER`: the person is not the owner of this installation. Only the owner receives a link.
- `INTAKE_RECIPIENT_UNLINKED`: the person has no Console account linked; run `ravi link` in this conversation.
- `INTAKE_LINK_UNAVAILABLE`: the Console does not offer credential links yet, the installation is not logged in (`ravi login`), or the Console reported a different key fingerprint.
- `INTAKE_TARGET_EXISTS`: the target already has a value; rotation is a separate step.
