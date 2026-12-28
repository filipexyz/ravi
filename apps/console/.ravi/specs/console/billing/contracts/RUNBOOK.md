# Contract billing runbook

## Turn it on

1. In Asaas, enable Pix on the account (boleto works without it) and create an
   API key. Start with a sandbox account (`https://sandbox.asaas.com`).
2. Create a webhook in Asaas (Integrations, Webhooks) pointing at
   `https://console.ravi.bot/api/internal/billing/asaas/webhook`, with an
   authentication token you generate, the "sequential" queue, and the payment
   events `PAYMENT_CONFIRMED`, `PAYMENT_RECEIVED`, `PAYMENT_RECEIVED_IN_CASH`,
   `PAYMENT_OVERDUE`, `PAYMENT_REFUNDED` and `PAYMENT_DELETED`.
3. Set on the Console (Vercel), never in chat or logs: `ASAAS_API_KEY`,
   `ASAAS_WEBHOOK_TOKEN` (the token from step 2) and `ASAAS_ENV=production`
   only for the production account.
4. Merge to `main`: Vercel runs migration `0053_billing_contracts`. Until
   `ASAAS_API_KEY` is set, issuing answers `payment_provider_not_configured`
   (503). Until `ASAAS_WEBHOOK_TOKEN` is set, the webhook answers 503.

## Bill a client

1. `/manage/clients`: open the organization (or create it with its owner's
   email; the owner must have signed in once).
2. Save the contract: fixed lines as negotiated, metered items only when the
   contract bills usage. It starts on a month; the previous version ends the
   month before.
3. `/manage/installations`: mark the client's installations billable.
4. The client's owner, admin or billing member fills in the billing details in
   Settings, Billing.
5. After the month ends, prepare the invoice for it, add adjustments, check
   the total and issue it. The client sees it with Pix and boleto in Settings,
   Billing; the webhook marks it paid.

## Diagnose

1. `billing_provider_events` lists every webhook delivery with its `outcome`:
   `unknown_payment` means a charge Ravi didn't issue, `no_change` a stale or
   repeated state, a null `processed_at` a delivery that failed mid-way (Asaas
   retries it, and the retry is processed again).
2. No rows at all: the webhook isn't configured or its token doesn't match
   (the endpoint answers 401). Asaas pauses a webhook queue after repeated
   failures; resume it in the Asaas dashboard.
3. An invoice stuck in `issued` after the client paid: "Check payment" on the
   invoice reads the charge from Asaas and applies it.
4. Every operator write is in `audit_events` under `billing.*`.
