# AGENTS.md: Stripe SFCC B2C Connector

This is a short contract for developers and coding agents who change or extend this connector. Read it before you override a cartridge, register a hook or change a payment flow. Merchant documentation: https://docs.stripe.com/connectors/salesforce-commerce-cloud

**Rule:** a pull request that adds or changes a hook, a site preference, a route or a payment flow updates this file and `CHANGELOG.md` in the same pull request.

## 1. Cartridges and paths

| Cartridge | Framework | Role |
|---|---|---|
| `int_stripe_core` | both | Stripe service layer, helpers, webhook job steps, metadata-backed models |
| `int_stripe_sfra` | SFRA | SFRA controllers (`StripePaymentsAPM`, `Stripe`), payment processor hook, templates |
| `app_stripe_sfra` | SFRA | client JS (webpack), `CheckoutServices` prepends, `checkoutHelpers` extension |
| `int_stripe_controllers` | SiteGenesis | SiteGenesis controllers and payment processor scripts |
| `app_stripe_core` | SiteGenesis | SiteGenesis client JS (static) and templates |
| `app_stripe_controllers` | SiteGenesis | SiteGenesis controller overrides |
| `bm_stripe` | BM | Quick Setup, Payment Methods Setup, refund and capture modules |
| `int_stripe_scapi` | headless | Shopper Custom API `stripe-checkout`, webhook controller `StripeWebhook-Notify` |

Cartridge paths:

```
SFRA:        int_stripe_core:int_stripe_sfra:app_stripe_sfra:app_storefront_base
SiteGenesis: int_stripe_core:int_stripe_controllers:app_stripe_core:app_stripe_controllers:sitegenesis_storefront_core
BM:          bm_stripe:int_stripe_core:bm_app_storefront_base
Headless:    int_stripe_scapi:int_stripe_core
```

Put merchant cartridges **left** of the Stripe cartridges. Extend with `module.superModule` and `server.extend` / `server.prepend` / `server.append`; do not copy connector files.

## 2. Payment flows (SFRA)

All Stripe methods use the payment processor `STRIPE_APM`. A payment instrument is a Stripe instrument when its method ID starts with `STRIPE_` or its method uses `STRIPE_APM` (`checkoutHelper.isStripePaymentInstrument` / `isStripePaymentMethodID`). The webhook job places the order. The storefront never calls `OrderMgr.placeOrder`.

| Flow | Method | Submit route | Payment object |
|---|---|---|---|
| Payment Element | `STRIPE_PAYMENT_ELEMENT` | `CheckoutServices-PlaceOrder` (prepend) | Payment Intent, created and confirmed server-side with a Confirmation Token |
| Checkout Sessions (`stripeUseCheckoutSessions`) | `STRIPE_PAYMENT_ELEMENT` | `CheckoutServices-PlaceOrder` (prepend) | Checkout Session, confirmed by Stripe.js after the order exists |
| Bank Transfer | `STRIPE_BANK_TRANSFER` | `CheckoutServices-PlaceOrder` (prepend) | Payment Intent with `customer_balance` |
| Express Checkout | (wallet) | `StripePaymentsAPM-StripeQuickCheckout` (`submitOrderHelper`, Express Checkout mode) | Payment Intent created unconfirmed, confirmed by Stripe.js |

**The PlaceOrder prepend** (`app_stripe_sfra/cartridge/controllers/middleware/checkoutServices.js`) runs only for baskets with a Stripe instrument; other baskets go to base PlaceOrder through `next()`. For Stripe baskets it validates the basket the SFRA way, then calls `submitOrderHelper.submit(basket, input, adapter)` (`int_stripe_core/cartridge/scripts/stripe/helpers/submitOrderHelper.js`), and ends the request with `res.json` + `route:Complete`. **Base PlaceOrder and PlaceOrder appends never run for Stripe orders.** Use the `app.stripe.submitorder.*` hooks (section 4) instead.

**`submitOrderHelper`** is the storefront-independent submit flow: Stripe instrument, Checkout Session ID and Confirmation Token checks, `app.stripe.submitorder.validate`, order creation, authorization, fraud check, then the Payment Intent or the Checkout Session link. With `input.expressCheckout` it skips the input checks, adds the `STRIPE_PAYMENT_ELEMENT` instrument to the order and creates an unconfirmed Payment Intent. Storefront steps come from the adapter (`createOrder`, `authorize`, `fraudCheck`, optional `buildPaymentIntentPayload`; without it the core `paymentIntentPayloadHelper` is used with `input`); it returns a `reason` on error, never storefront messages or URLs. `failOrderIfUnpaid(order, errorMessage)` fails a CREATED order unless its Payment Intent is paid or processing (or its Checkout Session is complete), then expires the open session and cancels the open Payment Intent. Keep SFRA (and other framework) code out of it; the SFRA adapter and responses are in `int_stripe_sfra/cartridge/scripts/stripe/submitOrderAdapter.js`, used by the PlaceOrder prepend and `StripeQuickCheckout`.

Other shared core helpers: `paymentIntentPayloadHelper` (Payment Intent payloads; `COHelpers.buildPaymentIntentPayload` / `buildExpressCheckoutPaymentIntentPayload` wrap it), `elementOptionsHelper` (Payment Element / Bank Transfer Element options). The order number reserved for a basket is on the Basket attribute `stripeOrderNumber` (and in the session); `StripePaymentsAPM-FailOrder` identifies the order by `orderID` + `orderToken`.

Order of checks before an order number is used: products, earlier fraud failure, `app.validate.order`, shipping and billing address, payment total, Stripe instrument, Checkout Session ID, Confirmation Token / Bank Transfer payment method, `app.stripe.submitorder.validate`. After `createOrder`: `handlePayments`, `app.post.auth`, `app.fraud.detection` (`fail` fails the order; `flag` sets `stripeFraudFlagged` and the job places the order NOT CONFIRMED).

SiteGenesis submits through `StripePayments-PaymentElementSubmitOrder` (`int_stripe_controllers`).

## 2a. Headless (SCAPI)

`int_stripe_scapi/cartridge/rest-apis/stripe-checkout` is a Shopper Custom API (`/custom/stripe-checkout/v1/organizations/{organizationId}/...?siteId=`, scope `c_stripe_checkout`):

| Endpoint | Function | Notes |
|---|---|---|
| `GET /config` | `getConfig` | publishable key, locale, Checkout Sessions flag, layout, capture method |
| `POST /baskets/{basketId}/payment-element-options` | `getPaymentElementOptions` | `elementOptionsHelper`; body `returnUrl` (https, required in Checkout Sessions mode, else 400); POST because it can create a Stripe customer, Customer Session or Checkout Session (GET has no transaction). In Checkout Sessions mode the basket's open session is updated and returned when its currency, customer and `returnUrl` are unchanged; otherwise a new one replaces it. Checkout Sessions mode needs the Basket attribute `stripeOrderNumber` (else 500 `configuration-error`) |
| `POST /baskets/{basketId}/bank-transfer-element-options` | `getBankTransferElementOptions` | `elementOptionsHelper` |
| `POST /baskets/{basketId}/submit` | `submitOrder` | body `paymentMethodId`, `confirmationToken` / `bankTransferPaymentMethod` (objects), `checkoutSessionId`, `expressCheckout`; returns `orderNo`, `orderToken`, `clientSecret`, `status`, addresses |
| `POST /orders/{orderNo}/fail` | `failOrder` | body `orderToken`, `errorMessage`; returns `{ kept }` |
| `POST /orders/{orderNo}/return` | `handleReturn` | body `orderToken`; called by the storefront's return page. Checks the Checkout Session (`complete`) or the Payment Intent (not `requires_payment_method` / `requires_source` / `canceled`), saves the returned payment method, fails an unpaid order; returns `{ success, status }` |

`scripts/stripe/scapi/scapiCheckoutHelper.js` checks the basket (products orderable, email, billing address, shipping address and method), removes the basket's other payment instruments (gift certificates are kept), runs `dw.order.calculate`, adds the Stripe payment instrument, then calls `submitOrderHelper.submit` with a headless adapter: core `checkoutHelper.createOrder`, `STRIPE_APM` authorized through `stripeApmHelper.Authorize` (as SFRA's `handlePayments`: methods without a processor are authorized; other processors use their `app.payment.processor.*` hook or `app.payment.processor.default`; gift certificates need `app.payment.processor.basic_gift_certificate`), `app.fraud.detection` when registered, core Payment Intent payloads. Errors are problem responses (400 / 409 / 500) named after the submit `reason`. `payment-outcome-unknown` (Stripe did not answer the confirmed Payment Intent create) leaves the order CREATED for the webhook job; `detail` names the order, and the shopper should not pay again. `app.stripe.submitorder.validate` receives `{ form: body, headless: true }` as `req`.

Return page: in Payment Element mode the storefront sets `return_url` in `stripe.createConfirmationToken`; in Checkout Sessions mode it sends `returnUrl` to `payment-element-options`. Keep `orderNo` and `orderToken` (sessionStorage) before confirming, then call `/return` from that page. The Link persistent-token cookie that SFRA's `HandleAPM` sets is not set on headless.

Express Checkout shipping has no Stripe endpoint: on `shippingaddresschange` / `shippingratechange` the storefront uses the Shopper Baskets API (shipment address, shipping methods, shipping method) and updates the Element amount from the basket total; on `confirm` it sets email and billing address on the basket, then calls `submit` with `expressCheckout: true`.

The webhook is the controller `StripeWebhook-Notify` (Stripe cannot send a SLAS token); create that endpoint in the Stripe Dashboard, since BM Quick Setup registers `Stripe-WebHook`. Without SFRA the job's order emails fall back to SiteGenesis templates: register `app.stripe.email` on headless sites.

## 3. Webhooks and jobs

1. `Stripe-WebHook` verifies the signature and stores the event as a `StripeWebhookNotifications` custom object with status `PROCESS`. Events are never processed inline.
2. The job **Stripe - Process Webhook Notifications** processes `PROCESS` notifications oldest first, each in its own try/catch. A notification that throws stays in `PROCESS` and is retried by the next run. The run then ends with exit status `FINISHED_WITH_WARNINGS`.
3. Final statuses: `PROCESSED` (handled), `IGNORED` (nothing to do: `charge.pending`, `review.opened`, unknown order on this site, unhandled event type). **Stripe - Delete Custom Objects** deletes old notifications by status; enable its `IGNORED` parameter.
4. Notifications are organization-scoped. A notification without a site ID is read by every site's job. "Order not found", "no Stripe payment instrument" and "source mismatch" set `IGNORED` only when the notification's site ID is the current site; otherwise it stays in `PROCESS` for the other sites.
5. **Job step modules are cartridge-qualified** (`int_stripe_core/steptypes.json`: `int_stripe_core/cartridge/scripts/stripe/jobs/...`). A copy of `processSavedNotifications.js` in a merchant cartridge never runs. Extend the job through the hooks below, not by copying it.

Order states set by the job: placed and PAID (captured), placed and NOT PAID (manual capture), failed (payment failed, Checkout Session expired, Radar review closed before placement), cancelled or marked not paid with a note (review closed refunded/disputed after placement; a partial refund keeps the order with a note). An order whose payment succeeded but cannot be placed stays CREATED with `stripePlaceOrderFailed = true`.

## 4. Server hooks (HookMgr)

All hooks are optional. The connector registers none of them. Register them in your cartridge's `hooks.json`. Calls go through `int_stripe_core/cartridge/scripts/stripe/helpers/stripeHooks.js`:

- **notify:** return value ignored;
- **filter:** returns the new value (unchanged if the hook returns nothing);
- **decide:** returns an object the connector acts on (`{}` if no hook is registered).

| Hook | Function | Arguments | Kind | Called |
|---|---|---|---|---|
| `app.stripe.submitorder.validate` | `validate` | `(basket, req)` | decide | PlaceOrder prepend and `StripeQuickCheckout`, before `createOrder`. `{ error: true, errorMessage, errorStage }` stops the submit |
| `app.stripe.submitorder.response` | `modifyResponse` | `(payload, { req, order })` | filter | every JSON response of the PlaceOrder prepend for Stripe baskets (`order` is null before `createOrder`) |
| `app.stripe.order.placed` | `onOrderPlaced` | `(order, event, { paid })` | notify | job, after the order is placed |
| `app.stripe.order.paid` | `onOrderPaid` | `(order, event)` | notify | job, when an already placed order becomes PAID |
| `app.stripe.order.failed` | `onOrderFailed` | `(order, event, { reason })` | notify | job; reason `payment_failed`, `review_closed` or `session_expired` |
| `app.stripe.order.refunded` | `onRefunded` | `(order, event, { amountRefunded, fullyRefunded })` | notify | job, per `charge.refunded` (refunds from BM and from the Stripe Dashboard). `amountRefunded` is a `dw.value.Money` |
| `app.stripe.email` | `sendOrderConfirmation` | `(order, event)` | decide | job; `{ handled: true }` skips the connector email |
| `app.stripe.email` | `sendOrderFailed` | `(order, event, { reason })` | decide | job; `{ handled: true }` skips the connector email |
| `app.stripe.webhook.event` | `beforeProcess` | `(notification, event)` | decide | job, before the connector handles a notification. `{ handled: true }` marks it `PROCESSED` and skips the connector |
| `app.stripe.webhook.event` | `onUnhandledEvent` | `(notification, event, { reason })` | notify | job, when a notification is set to `IGNORED` |

Contract:

1. A hook that throws is logged (category `stripe_hooks`) and the connector continues: notify is ignored, filter keeps the original value, decide runs the connector default. A hook never stops the job.
2. Job hooks run **after** the connector's transaction is committed. A hook that writes data uses its own `Transaction.wrap`.
3. `order.*` hooks run once per order change, not once per Stripe event. `beforeProcess` can run more than once for the same event (retries, several sites): make it idempotent, and check that the order belongs to the current site before returning `{ handled: true }`.
4. `app.stripe.order.refunded` needs `charge.refunded` in the webhook endpoint and in `stripeAllowedWebHookStatuses`.
5. Hooks registered only in storefront cartridges do not run in Business Manager.

## 5. Client extension points (SFRA)

`app_stripe_sfra/cartridge/client/default/js/stripe/extensions.js` exposes `window.StripeSFCC.addFilter(name, fn)`. `fn(value, context)` returns the new value; a filter that throws is skipped.

| Filter | Value | Context |
|---|---|---|
| `elementsOptions` | options passed to `stripe.elements()`, or `elementsOptions` of `initCheckoutElementsSdk()` | `{ scope, checkoutSession? }` |
| `paymentElementOptions` | options passed to `create('payment')` / `createPaymentElement()` | `{ scope, checkoutSession? }` |
| `submitOrderData` | data posted to `CheckoutServices-PlaceOrder` (read it in `app.stripe.submitorder.validate` through `req.form`) | `{ scope }` |

Event: `stripe:submitOrderResponse` on `body`, with the PlaceOrder response.

Register filters before checkout loads (or push into `window.StripeSFCC.filters[name]` before the connector bundle runs).

Templates: override the empty `checkout/billing/paymentOptions/thirdPartyTabs.isml` and `thirdPartyContent.isml` to render other payment methods next to the Stripe ones.

## 6. Configuration

Site preferences, custom attributes and the notification custom object are defined in `metadata/stripe_site_template/meta/` (groups `Stripe Configs`, `Stripe APM Configurations`). Services: `metadata/stripe_site_template/services.xml`. Jobs: `metadata/stripe_site_template/jobs.xml`. Re-import the metadata after every upgrade.

## 7. Invariants

1. The SFCC order is created before the Payment Intent is confirmed or the Checkout Session is linked.
2. Only the webhook job places orders.
3. Storefront code calls Stripe through `stripeService.js`; Business Manager code through `stripeBMService.js`.
4. Amounts sent to Stripe come from `checkoutHelper.getStripeAmount` / `currencyHelper` (zero-decimal and special currencies).
5. Payment Intent and Customer creation use `idempotencyHelper` keys.
6. Webhook events are trusted only after signature verification and confirmation with the Stripe API (`GET /v1/events/{id}`). The job re-checks Checkout Session amounts against the order total.
7. The Card Element is removed. Cards go through the Payment Element (`STRIPE_PAYMENT_ELEMENT`).

## 8. Build and deploy

```
npm install
npm run compile:js      # SFRA client JS -> app_stripe_sfra/cartridge/static (gitignored, build before upload)
npm run lint
npm run uploadCartridge # needs dw.json
```

SiteGenesis JS in `app_stripe_core/cartridge/static` is not compiled. Upload `bm_stripe` and `int_stripe_controllers` / `app_stripe_core` / `app_stripe_controllers` as needed. After upload: import the metadata, run BM Quick Setup per site and schedule both jobs.
