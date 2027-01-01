# Checks

- Only platform operators reach `/manage/clients`, `/manage/installations` and
  `/api/console/manage/billing/**`; an organization owner gets 404 in the UI
  and 403 from the API.
- `developer` and `viewer` get 403 from `/api/console/billing/**`; `billing`
  reads the contract and invoices but not the installations.
- Saving a contract creates a new version and ends the previous open version
  the month before; issued invoices keep pointing at the version they used.
- A fixed item bills quantity x unit price whatever is running; a metered item
  bills only the usage above the included quantity.
- Month boundaries use America/Sao_Paulo.
- Preparing a draft twice keeps adjustments and does not create a second
  invoice for the month.
- Issuing without legal name, CPF/CNPJ or billing email fails with
  `billing_profile_incomplete`; without provider configuration it fails with
  `payment_provider_not_configured`; neither changes the invoice.
- Issuing again after a failure that left a charge at the provider reuses that
  charge.
- The webhook rejects a missing or wrong `asaas-access-token`, stores each event
  once, and never moves a paid invoice back to overdue.
- An overdue invoice makes the account `past_due`; paying, refunding or
  canceling the last overdue invoice makes it `active` again.
- Billing routes read a request body only after authorizing the caller, and
  refuse bodies over their limit without buffering them.
- Organization UI and APIs never name the payment provider.
- Every operator write leaves an audit event with the operator as actor.
