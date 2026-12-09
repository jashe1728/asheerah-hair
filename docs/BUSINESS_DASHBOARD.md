# Asheerah Hair — daily business dashboard

## Interface and agreed workflow

- Live path: https://asheerahhair.com/gestao/
- Local interactive preview: http://127.0.0.1:8767/gestao/?demo=1
- Four Portuguese views: daily actions, orders, payments, supplier/shipping.
- Owner chose access for owner and client, manual copy/download of supplier summaries, orders needing action first, and two separate confirmations: supplier accepted, then parcel handed to courier.
- Authorized email addresses were supplied in the conversation and are stored only in the Worker's private MANAGEMENT_ALLOWED_EMAILS configuration. Do not publish the access list in this repository.

The interface includes product photos, options/quantities, customer/delivery information, status/date filters, search, CSV export, private notes, supplier summary download/copy, tracking reference and an attributed activity history. Brown/cream styling and the existing logo follow the storefront. Phone navigation and order cards are responsive.

## Payment and fulfillment rules

Online payments are read from the existing signed, amount-checked webhook. There is no button to mark a Stripe order paid manually. Pending online payment, failed/expired checkout and confirmed payment remain distinguishable.

Orange Money receipt confirmation requires a reference, explicit acknowledgement and the full order amount. It is recorded as an operator-attributed operations record. It does not currently update Apps Script accounting or send a second paid customer email. Do not treat this record as a complete accounting reconciliation.

Only paid orders can progress: new → sent to supplier → supplier accepted → courier received → delivered. Pickup instead uses ready for collection → collected after supplier acceptance. The operator sends the supplier summary manually, then registers that it was sent. No message is automatically sent to the supplier, courier or customer by these workflow buttons.

Orders before the configured MANAGEMENT_HISTORY_CUTOFF have an unknown initial fulfillment state. They require an operator to confirm the prior state against their records, with an observation, before supplier export/progression is offered. They are not silently treated as new unfulfilled orders. Existing explicitly saved operations remain authoritative.

The supplier summary contains the order reference, items/options, destination name, phone and delivery address. It omits retail prices and customer email. CSV cells escape quotes and neutralize formula prefixes. Downloads contain personal data and should only be shared with the responsible recipient.

### Supplier PDF (25 October 2026)

In order details, `Descarregar pedido em PDF` creates a branded English request for the supplier with reference, dates, products, variants, quantities and delivery/collection details. The management interface remains Portuguese. Copying the Portuguese text summary remains available. Only confirmed-paid, historically classified orders can be exported, as before. Downloading does not change the fulfillment stage; send manually, then register `Já enviei ao fornecedor` separately.

PDF generation runs entirely in the browser using self-hosted pdf-lib 1.17.1 (the existing project dependency). It makes no order writes or calls to payment services. No Worker, checkout, webhook, cron, provider configuration or secret changes are required. Customer email, prices, coupons, payment-provider IDs and private notes are omitted. Long documents paginate. PDFs are not stored on the server. The desktop and phone use the same download control.

Confirmations require acknowledgement. Concurrent edits require refresh rather than silently overwriting another operator. There is no delete, refund, financial reversal or fulfillment rollback in v1; the owner can request a correction workflow next.

Financial cards show gross order amounts, not processor balances, payouts or profit. Fees, refunds and supplier costs are not reconciled. Lists paginate in batches of 100; a visible partial-summary warning remains while more pages exist. Search and totals apply to loaded records. The daily view prioritizes paid orders ready for the supplier, unpaid requests, supplier/courier work, then completed/incomplete checkouts.

## Private email sign-in

Cloudflare Zero Trust was not provisioned on the account. To avoid a separate service setup, authentication is built into the app using the existing verified noreply sender and Resend credential.

- Only the exact private email allowlist can receive a code or create a session. The public start response does not reveal whether an account is listed.
- Cryptographically random six-digit codes expire after ten minutes. Codes are stored as salted hashes and can be used once, with conditional writes preventing concurrent replay.
- Five attempts per code; 30 verification requests per IP per 15 minutes; 20 start requests per IP per 15 minutes; three emails per account per 15 minutes; 30 login emails per day across the application.
- Random 256-bit session tokens are stored as hashes. The __Host-ah_management cookie is HttpOnly, Secure, SameSite=Strict, host-only and expires after eight hours. Tokens are never returned in JSON or saved in browser storage.
- Removing an account from the allowlist invalidates its sessions on their next request. Sign-out deletes the session and clears displayed order information. A scheduled sweep deletes expired auth records.
- Same-origin JSON is required for login, logout and every mutation. Sensitive JSON is private/no-store and has no cross-origin permission. The dashboard page proxy adds CSP, frame denial and no-store headers; it does not forward cookies or identity headers to static hosting.
- Production customer records remain only in browser memory. Demo mode is available only on localhost/127.0.0.1 with ?demo=1, uses a separate localStorage key and synthetic data, and never falls back from an unauthenticated production request.

This login relies on the security of the two authorized mailboxes. A stronger identity provider or passkeys can be introduced later if the owner wants them.

## Server and order history

- backend/management-auth.cjs: one-time codes, sessions, rate limits, expired-record cleanup.
- backend/business-dashboard.cjs: private order listing, workflow mutations, private static-page proxy, durable snapshots and recent-history backfill.
- business-orders/<id>.json: private immutable checkout details plus authoritative payment-state updates. Paid status cannot be downgraded by an older snapshot.
- business-operations/<id>.json: manual receipt confirmation, fulfillment stage, notes, tracking and audit entries. R2 conditional writes enforce the current operations version.
- management-auth/: expiring login and session records. Never include these records or their values in source control or issue payloads.

MANAGEMENT_CAPTURE_ENABLED=1 enables archival writes when checkout snapshots are created/updated. Existing email copies have a 30-day cleanup policy, so business history uses a separate namespace. A scheduled backfill copies existing recent notification snapshots in batches of 50, marking completion only after its full sweep. Fictional isTest records are excluded. A visible loading notice remains until the initial import completes.

New orders are captured immediately; the existing ten-minute scheduled trigger performs backfill and auth cleanup without a schedule change. Business history itself has no automatic deletion policy in v1. Agree longer-term retention, deletion/correction and exports with the owner. Orders already removed from the notification spool require a separate authenticated accounting import; they cannot be reconstructed from the catalogue.

Routes: /gestao* and /management-api/* on the existing Worker. No payment secrets, new provider keys, mailbox passwords or access lists are shipped in frontend assets. The client uses the app, not provider consoles.

## Verification and remaining acceptance

155 Node checks passed for the initial release, including existing checkout/email regressions and new auth, replay/concurrency, expiry, allowlist, CSRF, workflow/payment gating, historical classification, pickup, archival retention, test exclusion, export privacy, CSV formula handling and page-header checks. A further regression verifies compatibility with already-issued API-scoped sessions and their revocation on logout. Wrangler dry-run bundles successfully.

The local synthetic preview was exercised through receipt confirmation, supplier handoff, supplier acceptance, courier tracking, note persistence, search, summary copy/download button behavior, and desktop/phone layout. The supplier summary's contents are tested directly; a browser automation download-event wait was unavailable, so a saved downloaded artifact was not independently inspected.

The dashboard was published and the live API rejected missing/forged sessions, unlisted-account verification and cross-origin sign-in. The live page returned CSP/frame-denial/no-store headers and had no browser console errors. Shelton confirmed successful live sign-in using his inbox code on 23 October 2026. No real order was modified for testing. Older accounting history, refunds/fees/profit, correction controls and Orange Money accounting synchronization remain follow-up work.

Authentication design reference: https://cheatsheetseries.owasp.org/cheatsheets/Forgot_Password_Cheat_Sheet.html (random, expiring, single-use codes and request/attempt limits).

## Deployment evidence — 23 October 2026

Initial app commit bd8b696 and historical-order safeguard f76d02a were published. Shelton confirmed live email-code sign-in. Unauthenticated/forged-session order listing returned 401; cross-origin login returned 403; an unlisted account could not verify a code. No real order was modified for acceptance testing. The normal scheduled backfill completed at 2026-10-23T13:11:03.357Z, verified from its timestamp marker without exporting customer data. The original ten-minute schedule is unchanged.

Final session compatibility work was isolated in a separate worktree after another process switched/reset the shared repository branch. Existing changes were preserved; already-issued scoped sessions remain valid until their normal expiry, and logout clears both supported cookie forms.
## Mobile refinement and connection checks

Owner-facing workflow and system connections: [OWNER_WORKFLOW.md](OWNER_WORKFLOW.md).

The mobile interface now uses fixed bottom navigation, concise phone headings, action-first tasks, readable order cards, quick status chips, expandable full-width advanced filters, full-screen detail and a persistent action footer. Form controls account for safe areas, dynamic viewport height and modal scroll locking. The desktop layout is retained; text-symbol icons were replaced with SVG icons. Dashboard HTML/JavaScript contain no pictographic emoji characters.

158 tests pass, including two new simulated checkout-to-dashboard ingestion tests. They verify that the checkout handler's durable order archive is what the authenticated management endpoint reads, for both online paid events and pending Orange Money requests. No real purchase or customer order was created for these checks.

## Order communications, focused actions, and unified history

Order details group actions visually into three areas:
- **Estado da encomenda:** Internal manual status logging (e.g., **Marcar pronta para recolha** for store collection, with pickup-aware **Preparar recolha na loja** list copy). Stage buttons never send an automatic customer email.
- **Documentos para fornecedor:** **PDF para fornecedor (EN)** and **Copiar resumo para fornecedor (PT)**, both strictly for manual sharing with the supplier.
- **E-mails à cliente:**
  - **Avisar atraso** (server-gated via `dashboardDelayEligible`): opens focused delay mode without carrier/PDF controls. Available for paid home-delivery (`new`, `supplier_sent`, `supplier_accepted`, `courier_accepted`) and store-collection (`new`, `supplier_sent`, `supplier_accepted`; stops at `pickup_ready`/`delivered`).
  - **Enviar seguimento** / **Corrigir seguimento** (server-gated via `dashboardTrackingEligible`): opens focused tracking mode for paid home-delivery orders at `courier_accepted`/`delivered` (never shown for store collection). Refreshing status (`Atualizar estado`) preserves unsaved carrier/code inputs and unsaved internal notes.
  - **E-mails e histórico:** Available on every existing order (including unpaid/incomplete orders, with no send controls). Projects a read-only unified `history` DTO from surviving durable metadata in `business-orders/` (automatic order emails), `operations.paidEmail` (legacy manual paid confirmations, excluding inert `dashboard_owned` markers), and `customerComms.messages` (dashboard delay/tracking/correction/receipt messages), without writing to storage, leaking provider IDs on broad list endpoints, inventing absent history, or reconstructing pruned sent bodies. Gated cancel/reconciliation controls remain collapsed inside support details exclusively for mutable dashboard `eventId`s.

The server checks eligibility when listing orders, opening the modal, creating the preview, approving and immediately before dispatch. Confirmed payment, historical classification, active-order and concurrency safeguards still apply. If an unresolved or in-flight communication exists on the order, the interface displays an upfront blocker explanation before new review.

### Immediate send after approval and cron fallback

1. Choose an estimated delay window (optional) and note (optional, sent verbatim up to 300 characters), then click **Rever aviso de atraso** to inspect the exact recipient, subject, plaintext and optional collapsed HTML preview (`Ver aspeto do email`).
2. Confirm the checkbox and click **Confirmar e enviar agora**.
3. The server checks `senderGate` server-side (blocking approvals when sending is disabled), durably commits the sealed approval to `queued` via R2 ETag CAS, and immediately attempts an **event-pinned** dispatch for that exact `eventId` using the same activation cutoff and daily dispatch rate budget (`dashboard-customer:dispatch:day`) as the scheduled worker.
4. If the dispatch budget is temporarily exhausted, the activation cutoff has not passed, or the provider responds with `429`, the durable `queued`/`retryable` state is preserved without claiming a send, and the ten-minute cron remains the fallback for retries and expired-lease recovery.
5. Status labels distinguish **Não enviado / Cancelado antes do envio** (unattempted), **Confirmado como não enviado** (reconciled post-attempt non-send), **Rejeitado pelo serviço de e-mail** (definite HTTP 4xx rejection), **Aprovado · na fila / A enviar / Envio adiado** (queued/in-flight/429 backoff), **Enviado ao serviço de e-mail** (only with valid provider ID, explicitly noting *Entrega na caixa de entrada ainda não confirmada*), **Registado como enviado (sem identificador)** / **Estado indisponível** (partial/malformed legacy metadata), and **Não foi possível confirmar · pedir apoio** (ambiguous/review with a fixed safe Portuguese reason). Reconciled records show their resolved outcome cleanly while preserving the original attempt cause inside collapsed technical support details.

The Resend HTTP adapter uses `redirect: 'manual'` (compatible with `compatibility_date = "2025-06-01"` and `nodejs_compat` without changing global Worker flags) so unexpected `3xx` redirects are never followed and never leak credentials; `3xx`, timeouts and transport/body anomalies remain conservatively `ambiguous` with fixed allowlisted diagnostic codes and never auto-resend.

### Shared transactional sending path

Automatic checkout/order confirmations, approved manual-payment confirmations, and dashboard receipt/tracking/correction/delay messages all call the same wire-level `backend/resend-request.cjs` sender. It sends a direct authenticated JSON POST to Resend, preserves the existing sealed payload bytes and each flow's original idempotency key, and never follows authenticated redirects. The shared helper returns the original provider response without parsing or rewriting it. Payment/approval gates, queue ownership, templates, recipients, attachments, response classification and retry policy remain in their existing flows; this does not merge queues or replay historical messages. Login-code and newsletter sending are outside this transactional refactor.

The runtime gate loads the actual shared CommonJS module in workerd and exercises both default global fetch (checkout's calling pattern) and explicitly injected fetch (manual/dashboard calling patterns). Regression tests invoke the real order, manual scheduler, tracking and delay paths and verify the shared sender is reached without changing payload bytes, full idempotency keys, disabled-send gates or duplicate protection. These are isolated synthetic tests, not evidence of live provider acceptance.

## Manual-order confirmation emails

The manual quote/review step uses the `MANUAL_ORDER_SIGNING_SECRET` Worker secret (at least 32 nonblank bytes; provision it securely, never in source or plaintext variables). For backwards compatibility, an absent dedicated key can use a sufficiently strong `WORKER_GAS_SECRET`, but an explicitly invalid dedicated key fails closed. Keep the legacy accounting integration secret unchanged when provisioning the manual quote key. A key change invalidates outstanding review tokens; review again before creating an order.

The production configuration enables both `ORDER_EMAIL_ENABLED=1` and `MANUAL_PAID_SCHEDULER_ENABLED=1`. Creating a manual order or confirming its payment does not send an email by itself. After confirming the actual receipt of payment, use **Rever e enviar e-mail**, review the recipient and order, and explicitly approve sending. The existing scheduled Worker then processes approved messages on its ten-minute cycle; no local computer or Hermes session needs to stay running. The email includes the generated order-summary PDF and the original short # reference.

Pending, processing, provider-accepted and needs-review states are distinct. Provider acceptance does not prove inbox delivery. Preserve the approved payload and idempotency evidence; investigate ambiguous outcomes rather than generating a fresh send request. Payment confirmation remains a dashboard record and does not synchronize manual-order accounting.
