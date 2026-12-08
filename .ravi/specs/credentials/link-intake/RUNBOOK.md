# Request a credential by link

From a private conversation that is not Slack (WhatsApp DM, for example), with
the person who will type the value as the verified sender of the turn. The agent
needs `mutate:credentials.requests:<target>`; that person needs
`mutate:credentials.secrets:<target>` and a Console account linked to this
conversation (`ravi link`). The command never grants permission.

```bash
ravi credentials request connection:omie:convit-pedidos --reason "Ler pedidos do Omie" --label "Convit pedidos" --backend keychain --json
ravi credentials request connection:omie:convit-pedidos --reason "Ler pedidos do Omie" --label "Convit pedidos" --backend keychain --json --execute
```

The answer has `delivery: "link"` and a `url`. Send the link in the reply and
never ask for the value. After the person says they sent it:

```bash
ravi credentials request-status connection:omie:convit-pedidos <requestId> --json
```

Only the same agent and session that asked can read the status. `stored` means
the value is in the backend; `open` means not sent yet; `expired` after ten
minutes (ask again).

## Refusals

- `INTAKE_PRIVATE_CHAT_REQUIRED`: the turn is in a group. Ask in a private conversation.
- `INTAKE_RECIPIENT_DENIED`: no verified person in the turn, or that person lacks the secrets capability.
- `INTAKE_RECIPIENT_UNLINKED`: the person has no Console account linked; run `ravi link` in this conversation.
- `INTAKE_LINK_UNAVAILABLE`: the Console does not offer credential links yet, or the installation is not logged in (`ravi login`).
- `INTAKE_TARGET_EXISTS`: the target already has a value; rotation is a separate step.
