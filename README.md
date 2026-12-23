# Universal Escrow Starter Kit

**Folio** is a working print marketplace. Choose a print, create an escrow order and
follow payment, release or refund in **My orders**. It starts in simulation mode
with no wallet, credentials, external API or installation step. Nothing ships.

[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/mGL-9S)

[Run locally](#run-locally) · [Railway setup](#deploy-on-railway) · [Connect testnet](#connect-base-sepolia) · [Integration guide](https://universal-escrow.xyz/docs/quickstart)

## Run locally

Use Node.js 22.13+ with built-in SQLite. There are no npm dependencies.

```sh
git clone https://github.com/spektr08/escrow-starter-kit.git
cd escrow-starter-kit
npm test
npm start
```

Open [localhost:3030](http://localhost:3030), choose **Buy with escrow**, then
**Create demo order** and **Simulate payment**. Try a release on one order and
a refund on another. The server signs each simulated event and runs it through
the same verification and order update code as a testnet delivery.

You can also run the store in Docker.

```sh
docker build -t folio .
docker run --rm -p 127.0.0.1:3030:3030 -v folio-data:/app/data folio
```

## Deploy on Railway

1. Click **Deploy on Railway** above, choose **Deploy Now**, then select your Railway project. The template uses the public starter repository and sets the HTTP port and health check for you.
2. Review the project and usage cost, then select **Deploy**. Simulation needs no wallet, key or other input.
3. Open the generated HTTPS domain and try an order. To customize the source, [fork this store](https://github.com/spektr08/escrow-starter-kit/fork) and connect your fork instead.
4. Before connecting testnet, attach a writable volume at `/app/data` to keep orders across deployments. Use one replica. A fresh volume may require `RAILWAY_RUN_UID=0` to initialize its permissions. The container drops to the node user before serving requests.

The health check is `GET /health`. Railway provides the port and public domain.
Without a volume, redeploying can erase orders. For a CLI deployment from
the standalone folder, run `railway login`, `railway up --new`, then
`railway domain`. See the [Railway deployment guide](https://docs.railway.com/cli/up).

## Connect Base Sepolia

The hosted sandbox requires test access. Use a dedicated test organization, a
test wallet with Base Sepolia ETH for gas and test USDC, and a separate seller address.
Never enter a seed phrase or private key in this app.

1. In the [testnet dashboard](https://testnet.universal-escrow.xyz/dashboard), create a **test** API key with `escrows:write`. The server only creates escrows.
2. Register `https://YOUR-SHOP-DOMAIN/webhooks/escrow` in **Developers → Webhooks**. Subscribe to `escrow.funded`, `escrow.released`, `escrow.refunded`, `escrow.disputed`, `escrow.resolved`, `escrow.cancelled` and `escrow.expired`. Save the signing secret shown once.
3. Set all four variables below together in the service's **Variables** and redeploy. For self-hosting, use the same variables and set `SHOP_ORIGIN` to the public HTTPS origin without a trailing slash. Locally, copy `.env.example` to `.env` and expose the server through a trusted HTTPS tunnel for real webhook delivery.
4. Click **Send test event** in the dashboard and confirm a 200 response. A test event leaves every order unchanged.
5. Buy a print, enter the shop access code, and fund with a test wallet at the hosted checkout. Return in the same browser. A verified event changes the status to **Held in escrow**. Use **Review release** to open the hosted release page and sign there.

| Variable | Value |
| --- | --- |
| `ESCROW_API_KEY` | Server-side test key. Live keys are rejected. |
| `ESCROW_WEBHOOK_SECRET` | Signing secret of this shop's endpoint. |
| `SELLER_WALLET` | Public EVM address of the test seller for all three sample listings. |
| `SHOP_ACCESS_CODE` | A random passphrase of at least 12 characters shared only with testers. Keep it separate from the API key. |

If a payment appears stuck, check webhook delivery history, correct the endpoint
or secret, and replay the event. You can retry a failed create from **My orders**.
The saved request and idempotency key stay the same.

## Adapt the example

- [escrow.mjs](escrow.mjs) holds the catalog, prices in six-decimal USDC units, checkout request, response checks and event transitions. Customize the catalog here and add matching SVG files under `public/`.
- [server.mjs](server.mjs) keeps secrets and the price decision server-side. It checks the raw webhook body, signature timestamp, organization, escrow, reference, chain and amount. Repeated deliveries and older states cannot undo a completed release or refund.
- [public/shop.js](public/shop.js) displays the latest order state. A return URL only selects an existing order. It cannot prove payment.
- [test/shop.test.mjs](test/shop.test.mjs) exercises the server over HTTP using synthetic credentials and a stubbed gateway. It makes no blockchain transactions.

This teaching example supports simulation and Base Sepolia only. Browser cookies
give access to up to 50 recent orders for seven days. Demo rows are cleaned up on
new purchases after 24 hours. Testnet records stay in the volume. Use real buyer
accounts, seller onboarding, abuse controls, reconciliation, retention rules and
backups before adapting this flow for a live business.
