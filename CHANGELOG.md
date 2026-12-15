# CHANGELOG

## 24.2.0
* Before importing the metadata, delete the 'stripeApiKey' and 'stripeWebhookSigningSecret' attribute definitions (Administration > Site Development > System Object Types > SitePreferences): both are now password preferences, and an import cannot change an attribute's type. Import the metadata, then run Stripe Quick Setup again (the stored values are deleted with the definitions)
* Restricted API keys need the 'Events: Read' permission, otherwise webhooks are not stored
* Enable the new status 'IGNORED' in the 'Stripe - Delete Custom Objects' job
* SFRA: run 'npm run compile:js'. Remove the mini-cart Express Checkout code from your 'miniCart.js' (keep the 'stripeMinicartExpressCheckoutButton' include in 'miniCart.isml')
* SFRA (breaking): 'StripePaymentsAPM-PaymentElementSubmitOrder' and 'COHelpers.validateBasketAndOrder' are removed. Stripe orders are submitted through 'CheckoutServices-PlaceOrder' (prepended): move customizations there. PlaceOrder appends don't run for Stripe orders; use the 'app.stripe.submitorder.*' hooks
* SFRA (breaking): 'checkoutConfig.order.number' is removed from the 'stripe-checkout-config' block
* SFRA (breaking): the connector mounts the mini-cart Express Checkout button ('stripe.minicartExpressCheckout.js'); its config id is now 'stripe-minicartExpressCheckout-config'
* Removed: 'StripePaymentsAPM-GetCustomerEmail'
* New cartridge 'int_stripe_scapi' for headless storefronts (PWA Kit, Storefront Next), cartridge path 'int_stripe_scapi:int_stripe_core'
* New optional server hooks (see AGENTS.md): 'app.stripe.submitorder.validate' / 'response', 'app.stripe.order.placed' / 'paid' / 'failed' / 'refunded', 'app.stripe.email', 'app.stripe.webhook.event'. A hook that throws is logged ('stripe_hooks') and never stops checkout or the job. 'app.stripe.order.refunded' needs 'charge.refunded' in the webhook endpoint and in 'stripeAllowedWebHookStatuses'
* SFRA client extension points: 'window.StripeSFCC.addFilter' ('elementsOptions', 'paymentElementOptions', 'submitOrderData') and the 'stripe:submitOrderResponse' event
* SFRA: empty templates 'thirdPartyTabs.isml' and 'thirdPartyContent.isml' to add other payment methods without copying the Stripe templates
* New site preferences 'stripePaymentElementLayout' (Auto, Tabs, Accordion) and 'stripeSendFailedOrderEmail' (default on)
* 'app.fraud.detection' returning 'flag' sets 'stripeFraudFlagged'; the webhook job places the order as NOT CONFIRMED, as in base SFRA
* New AGENTS.md: cartridge paths, flows, webhook statuses, hooks and extension points
* Webhook job: a failing notification stays in 'PROCESS' for the next run instead of stopping the run (exit status 'FINISHED_WITH_WARNINGS'). Notifications are processed oldest first; those that cannot be processed get 'IGNORED'
* Webhook job: a paid order that cannot be placed stays CREATED with 'stripePlaceOrderFailed' for manual review (it was failed). Failure events for placed or cancelled orders are ignored
* Webhook job: a Radar review closed as refunded or disputed cancels a placed order (exported orders are marked not paid, with a note). An approved review marks the order PAID only when the payment is captured. Review events are handled by the site that created the Payment Intent
* Webhook job: payment method details are saved for every payment method; an email error no longer fails the notification; no 'order failed' email for an order that was not failed
* Risk level and score are saved at submit (the Stripe API no longer returns 'charges'); SiteGenesis also saves the payment method details
* Order numbers: re-creating a Checkout Session no longer skips one. The reserved number is also kept on the new Basket attribute 'stripeOrderNumber'; SFRA Express Checkout orders use it ('COHelpers.createOrder' takes an optional { stripeExpressCheckout: true })
* Checkout Sessions: the basket's open session is updated instead of replaced (page reload, shipping or coupon change), so the shopper's input in the Payment Element is kept. A new session is created when the currency, customer or return URL changed, when the session expires within 30 minutes, or when Stripe rejects the update (e.g. an older 'stripeApiVersion'). New route 'StripePaymentsAPM-UpdateCheckoutSession'
* Place Order: when Stripe does not answer the payment request, the order stays CREATED for the webhook job (with a note) and the shopper is asked to check their email before ordering again. Headless: an error response when the Basket attribute 'stripeOrderNumber' is missing in Checkout Sessions mode; return URLs with a #fragment keep the session ID
* SFRA checkout: payment errors are shown on the page; Place Order errors lead to the cart, the error page or the shipping step, as in base SFRA; when the total changes, the Elements are updated in place and keep the shopper's input
* Express Checkout: the SFRA wallet opens immediately on click and loads shipping rates when it reports the address; addresses without line 2 and multi-word last names are saved correctly
* Payment Element: 'captureMethod' is passed to Stripe.js (with manual capture, only methods that support it are shown); Checkout Sessions use 'stripePaymentElementStyle'; in billing details 'auto' mode the phone, country and postal code entered in the Element are kept. The Bank Transfer Element offers only bank transfer
* Payment methods on the 'STRIPE_APM' processor are treated as Stripe methods whatever their ID ('checkoutHelper.isStripePaymentMethodID')
* New Stripe Customers get 'preferred_locales' from the storefront locale
* 'StripePaymentsAPM-FailOrder' identifies the order by the 'orderID' and 'orderToken' returned by Place Order, and cancels the failed order's open Checkout Session or Payment Intent
* Business Manager: refund, capture and setup errors show Stripe's message instead of the raw JSON response
* SFRA is detected from the cartridge path when 'stripeIsSFRA' is off
* Code structure: shared submit flow 'submitOrderHelper' with the SFRA 'submitOrderAdapter'; new helpers 'paymentIntentPayloadHelper' and 'elementOptionsHelper'; the SFRA processor hook takes the payment method ID from 'CheckoutServices-SubmitPayment'
* Fixes: 'FailOrder' with a gift certificate; Element options when the basket is gone; checkout script without the billing or summary buttons; 'hooks.json' references in 'app_stripe_core' and 'app_stripe_controllers'; webhook events the connector does not store; the Payment Intent payload reads only the current method's input

## 24.1.2
* Checkout Sessions: the webhook job also checks the Checkout Session amount against the order total 
* ISK and UGX amounts are sent to Stripe as two-decimal values (x100), as Stripe requires; they were 100x too small. Applies to checkout, BM refunds / captures and 'charge.refunded' order notes
* Express Checkout on the product page shows the right amount for zero-decimal currencies (it was multiplied by 100)
* Stripe amounts are computed in one place ('checkoutHelper.getStripeAmount', new 'currencyHelper.js'). Customizations that convert amounts themselves should use these helpers
* Business Manager: the cartridge path must include 'int_stripe_core' ('bm_stripe:int_stripe_core:bm_app_storefront_base')
* SFRA: 'CheckoutServices-PlaceOrder' rejects baskets that hold a Stripe payment instrument (they go through 'StripePaymentsAPM-PaymentElementSubmitOrder'). 'CheckoutServices-SubmitPayment' removes Stripe payment instruments when another payment method is submitted
* Express Checkout uses the shipping and billing address chosen in the wallet, even when the basket already has one
* SiteGenesis Express Checkout: guest checkout, shipping rate changes and addresses with special characters now work
* MGA amounts are sent to Stripe as zero-decimal values. 'charge.refunded' order notes record each refund's own amount

## 24.1.1
* Webhooks: charge.refunded amounts (order note and invoice refund transaction) are converted using the currency's decimal digits instead of assuming 2

## 24.1.0
* Checkout Sessions Implementation
* Adaptive Pricing with Checkout Sessions
* Checkout Sessions are off by default ('stripeUseCheckoutSessions'). Before enabling them on an existing installation, add 'checkout.session.completed', 'checkout.session.async_payment_succeeded', 'checkout.session.async_payment_failed' and 'checkout.session.expired' to the Stripe webhook endpoint and to 'stripeAllowedWebHookStatuses' (Quick Setup does both). Orders whose Checkout Session expires unpaid are failed by the webhook job
* Defaults and recommended values for 'stripeApiVersion'/'stripeApiURL' '2026-04-22.dahlia' are now 'https://js.stripe.com/dahlia/stripe.js'. Please make sure to update Site Preferences with these values, and also update the version in your Stripe Dashboard -> Developer Settings -> Preferences -> Default API version
* Improved localization logic
* Webhooks: duplicate deliveries of an already stored event are acknowledged with HTTP 200 instead of 500, so Stripe stops retrying
* Webhooks: the processing job no longer re-charges a source that already has a charge, and no longer marks failed / cancelled / already paid orders as paid again or moves exported orders back to export READY
* Webhook cleanup job only removes custom objects older than 'MinAgeInDays' (default 4) and 'StripeWebhookNotifications' retention is raised to 7 days (re-import metadata)
* Idempotency keys: money-moving calls use keys derived from the order / request and are retried once with the same key when the outcome is unknown
* BM refund / capture: double submits can no longer refund or capture twice, amounts are converted using the currency's decimal digits
* 'StripeProfile' service timeout raised from 3s to 10s (update the service profile in BM on existing installations)
* Removed the legacy card integration. Cards are paid through the Payment Element: before upgrading, make sure 'STRIPE_PAYMENT_ELEMENT' is enabled and 'CREDIT_CARD' is no longer assigned to 'STRIPE_CREDIT'
* Payment Element orders now store the card details correctly
* Bank Transfer: failed orders cancel their Payment Intent, so funds already received go back to the customer's cash balance instead of staying on the failed order
* Bank Transfer: the payment method ID is now 'STRIPE_BANK_TRANSFER' (was 'BANK_TRANSFER'), so it no longer takes over a 'BANK_TRANSFER' method assigned to another provider. Before upgrading, create 'STRIPE_BANK_TRANSFER' with processor 'STRIPE_APM' (or import 'payment-methods.xml') and disable 'BANK_TRANSFER'. IMPORTANT: If you are already using Stripe Bank Transfer under 'BANK_TRANSFER' payment method make sure to change back 'STRIPE_BANK_TRANSFER' with 'BANK_TRANSFER' after upgrading to the new version.
* Upgraded Webpack from version 4 to version 5 ('sgmf-scripts' 3.x, same build setup as SFRA 8), which fixes the 'compile:scss' build. Run 'npm install' before compiling
* SFRA client settings are now rendered as JSON config built by 'clientConfigHelper.js', replacing the hidden inputs.
* Removed the Protractor integration tests and the Mocha unit tests ('tests/' folder, 'protractor-conf.js', '.babelrc') along with their dev dependencies.

## 24.0.3 (2026-09-04) 
* Fix BM refund/capture amount conversion for zero-decimal currencies- #31

## 24.0.2 (2026-03-16)
* Implemented idempotency keys
* Fixed an error where 3DS error message was empty and the order was failing(with successful payment) when users were closing the website

## 24.0.1 (2025-10-22)
* Removed documentation from repository
* Fixed an issue where the site preference for billing details collection on payment element was not working poperly
* Removed code duplication on client side and refactored some functions

## 24.0.0 (2025-09-09)
* Bank transfer implementation as a new payment method
* Fixed an issue where changing the shipping address in the express checkout popup was not updating the shipping methods

## 23.9.1 (2025-08-11)
* Removed duplicated API key from service headers
* Populated stripeAccountID site preference within Quick Setup BM module

## 23.9.0 (2025-08-06)
* Controllers and client side js refactoring and optimization
* Customer sessions Implementation (replacing old saved cards tab that was using Card Payment Logic)
* APM cvc recollection 
* Minicart ECE 

## 23.8.0 (2025-02-18)
* Added Multi Capture Option as a configuration
* Card payment refactoring and JS updated to use handleNextAction instead of handleCardAction

## 23.7.0 (2024-12-09)
* Removed PRB related functonality
* Payment element now creates confirmation token before initalizing the payment. PaymentIntent creation now takes the Confirmation Token as a parameter and automatically confirms it.

## 23.6.0 (2024-09-05)
* Reduced number of API calls by merging and using expand option to include customer data in the stripeService.paymentMethods.list method from stripeWallet.js -> fetchSavedPaymentInstruments()  

## 23.5.0 (2024-07-01)
* Express Checkout for SFRA and Site Genesis

## 23.4.0 (2024-01-18)
* Business Manager module for capturing payments 
* Added the option to include Shipping Details in the payment intent payload
* Fixed an issue where a model was crashing the website when the session was expiring during the checkout
* Fixed an issue where closing 3DS popup right after confirming it on mobile was resulting in a successful payment but a failed order
* Removed URL brackets from the service header.

## 23.2.0 (2023-04-24)
* Stripe Payment Element: Defer intent/decoupled payment intent creation on init of Stripe Payment Element widget
* Stripe Card Payments: Bug fix redirecting to Order Completed Page instead of Order failure page on 3DS card decline

## 23.2.0 (2023-03-03)
* fix Saved Card functionality - not saving cards when capture mode is enabled
* merge confirmPaymentIntent and placeOrder in one request instead of separate AJAX calls
* merge create SFCC order and Stripe payment intent into one request instead of separate AJAX calls
* clean up session privacy variable for Stripe Order Id after placing an order

## 23.1.0 (2023-02-06)
* Card payments: add additional check to generate new payment intent on place order
* Stripe Payment Element: Init card details for Card Payments in OMS


## 22.4.0 (2022-12-10)
* clean up deprecated payment methods
* Card payments: create SFCC order before making a call to Stripe to authorize/capture the payment
* fix issues order confirmation email locales
* fix issues Payment discrepancy issue and e-mail order confirm sent twice
* fix issue with OM app orders sync
* Note: In 22.4.0 we have made major changes (as a hotfix) of the Checkout flow when create a Payment Intents in Stripe and creating of SFCC orders. For card payments, the SFCC order is being created first, then on success we create a new payment intent and make a call to Stripe to authorize/capture. For Stripe Payment Elements, the SFCC order also is being created first in status ‘Created’, then on success in SFCC there should be receive Stripe payment_intent.succeeded webhook which will be processed then by ‘Stripe – Process Webhook Notifications’ job which will change the order status accordingly.

## 22.3.0 (2022-11-14)
* fix issue with not writing meta data to payment intent

## 22.2.0 (2022-07-01)
* add Stripe Radar Support

## 22.1.0 (2022-06-02)
* add Stripe Payment Element

## 21.3.0 (2021-09-13)
* add OM app support
* add EPS
* add P24

## 21.2.0 (2021-06-01)
* add Paypal (beta) support

## 21.1.0 (2021-03-19)
* add Multibanco
* add credit card form customizable
* add quick setup BM page
* add Klarna support

## 20.2.0 (2020-07-22)
* add ACH debit
* add WeChat pay

## 20.1.0 (2020-02-01)
* Update documentation to match the new Salesforce template

## 18.1.0 (2019-04-15)
* Update to use Stripe elements, sources, payment request button, webhooks and asynchronous payments

## 16.1.0 (2019-07-30)
* Initial release

