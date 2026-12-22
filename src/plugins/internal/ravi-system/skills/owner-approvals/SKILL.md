---
name: owner-approvals
description: |
  Ações que o agente pede e o dono da instalação aprova no canal (cartão no Slack, "aprovo" no WhatsApp), sem o operador abrir terminal. Use quando um comando responder `status: pending` com `requestId`, ou quando precisar de:
  - `ravi owner claim` (primeiro dono de uma instalação nova; devolve um código, não um pedido)
  - `ravi db prune` (apagar linhas antigas; irreversível)
  - `ravi bridge init|enroll|revoke` (ponte privada do Console)
  - acesso total de um contato (`permissions request`), `apps trust|install|allow`, `contactSandbox agent`
  - entender quem aprova, quanto dura o pedido e o que fazer enquanto espera
---

# Pedidos ao dono

> Compõe com: permissions (acesso total), apps (instalar e confiar), sessions (aguardar sem travar).

## Regra

O agente **pede**; o dono verificado **aprova** no canal onde ele está. O agente nunca aprova, nem por tag, nem por outro contato. A identidade de quem aprova vem do remetente verificado da plataforma, nunca do texto. O terminal do operador é um atalho opcional, não o único caminho.

## Como o pedido se parece

Dentro de um turno, o comando que precisa do dono não executa: ele grava um pedido com o plano exato e devolve `status: "pending"` com um `requestId`. O formato varia por comando; os campos comuns são `requestId`, `expiresAt`, `reused` e `deliveries`:

```json
// db prune, bridge init/enroll/revoke: profile "owner-command"
{ "status": "pending", "requestId": "...", "expiresAt": 1234567890, "reused": false,
  "profile": "owner-command", "command": "...", "target": "...",
  "deliveries": [{ "contactId": "...", "channel": "slack" }], "hints": ["..."] }
// apps trust|install|allow: profile "app-trust" | "app-install" | "app-allow", com o app no plano
// permissions request: o formato próprio do pedido de acesso (profile full-access, etc.)
```

Para saber o estado de **qualquer** desses pedidos, use `ravi permissions request-status <requestId>`: ele serve aos de acesso total, de app e de comando do dono, e devolve `status`, `expiresAt`, quem decidiu e `applied` (lido de volta, não só o status).

- O pedido tem prazo (`expiresAt`, em epoch), é de **uso único** e fica preso ao plano mostrado: plano diferente, reuso ou pedido vencido não executa. Leia o `expiresAt` da resposta em vez de assumir um prazo; só o código de `owner claim` tem 10 minutos fixos.
- Um "não" do dono é resposta: não reenvie o mesmo pedido em seguida; pergunte ao humano o que mudou.
- `reused: true` significa que já havia um pedido igual aberto; não crie outro.
- Sem `--execute` o comando só mostra o plano e quem seria perguntado (sai com exit 3). Com `--execute`, de dentro de um turno, ele **envia** o pedido ao dono.
- Diga ao humano o que pediu e onde ele aprova (`deliveries`). Não repita o pedido enquanto o anterior estiver aberto.

## Comandos que passam por aqui

| comando | o que pede ao dono |
|---|---|
| `ravi db prune [--dry-run] [--vacuum] [--checkpoint] [--execute]` | apaga linhas antigas de `session_events`, `session_trace_blobs`, `audit_log`, `cost_events`, `message_metadata` **e as sessões efêmeras expiradas**; **não desfaz**. Rode `--dry-run` primeiro para ver a contagem. O teto aprovado limita o próprio `DELETE` |
| `ravi bridge init [--execute]` | cria a identidade local da ponte e imprime só o material público; uma identidade existente é só lida |
| `ravi bridge enroll <arquivo.json> [--execute]` | fixa a autoridade do Console da instalação gerenciada (caminho absoluto do arquivo, de um turno) |
| `ravi bridge revoke <id> [--execute]` | revoga um enrollment |
| `ravi permissions request full-access --to contact:<id> --chat <chat> --agent <id> --execute` | acesso total do contato naquela conversa; acompanhe com `ravi permissions request-status <requestId>` |
| `ravi apps trust|install|allow ... --execute` | liberar app; o cartão mostra o diff de poder do manifesto |

### `owner claim`: o código, só por DM

`ravi owner claim [--execute]` não pede nada ao dono (a instalação ainda não tem um). Ele cria um **código de uso único, válido por 10 minutos**, que torna dono quem o enviar ao bot **numa mensagem direta (DM)**; em grupo ou canal o código não vale. Se já existe dono, falha com `OWNER_ALREADY_SET`. De um chat, só quem já tem admin pede, e o código é dele (`OWNER_CLAIM_NOT_ADMIN` para os outros). Sem `--execute`, mostra o plano e sai com exit 3. Entregue o código só à pessoa que vai ser dona.

Se um comando recusar com `FULL_ACCESS_APPROVAL_REQUIRED` ou mandar o operador ao terminal, não procure um atalho com outro nome: o caminho é o pedido ao dono. `permissions allow full-access --apply` é recusado para qualquer chamador.

## Enquanto espera

- Termine o turno dizendo qual aprovação está pendente e onde. Não faça polling em laço.
- Numa thread, declare a espera: `ravi sessions report "aguardando o dono aprovar <o quê>" --awaiting decision --ask "<uma linha>"`.
- Pedido vencido: crie outro, uma vez, dizendo ao humano que o anterior expirou.
