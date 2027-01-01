# SRAZU alert server (Render)

Node + Express server that watches prices and sends Telegram alerts.
It is the other half of the app: the app in `../` registers alerts here,
this server checks the price every 5 seconds and messages the user's
own Telegram bot when the level is crossed.

## The bug that was fixed on 2026-12-22

The app used to send the alert as `{ ..., price: 123 }`, but the server
only read `alert_price` / `sync_price`. So the server saw price `0` and
treated every new alert as a **deletion** — it removed the alert and
never sent the Telegram confirmation, let alone the trigger message.
That is why an alert "was set, took a screenshot, but never arrived".

Fixed on both sides so it cannot happen again:
- **Client** (`../app.js`) now sends `price`, `alert_price` and
  `sync_price` together, and logs it if the server rejects the request.
- **Server** (`index.js`) now accepts `alert_price` **or** `price`
  (same for `sync_price`), and returns HTTP 400 if no price is sent
  at all, instead of silently deleting the alert.

Also fixed in this version:
- Hyperliquid alerts now work on the server (price via `allMids`,
  coin name without `USDT`); before, a Hyperliquid alert was checked
  against Bybit with the wrong symbol.
- Added `GET /health` → `{ "status": "ok", "active_alerts": N }`.
- If Render has no persistent disk, the alerts file falls back to
  the local `alerts.json` instead of failing every save. Note: on a
  free Render service without a disk, alerts are still lost on a
  restart — that is expected, and it is one reason the paid Render
  plan (about $7/month) matters.

## Run locally

```bash
cd server
npm install
node index.js
# Server on http://localhost:10000
```

## Test it (with a dummy token — no real Telegram message is sent)

```bash
# 1. Health check
curl http://localhost:10000/health

# 2. Register an alert the way the OLD app did (price only) —
#    this used to delete the alert, now it must register it:
curl -X POST http://localhost:10000/set_alert \
  -H 'Content-Type: application/json' \
  -d '{"device_id":"test-1","exchange":"bybit","symbol":"BTCUSDT","price":90000,"token":"123:FAKE","chatId":"123"}'

# 3. Check it is stored:
curl http://localhost:10000/debug

# 4. Remove it again:
curl -X POST http://localhost:10000/set_alert \
  -H 'Content-Type: application/json' \
  -d '{"device_id":"test-1","exchange":"bybit","symbol":"BTCUSDT","price":0,"token":"123:FAKE","chatId":"123"}'
```

With a dummy token the server logs a Telegram error and still
returns `{"status":"ok"}` — that is normal. With a real bot token and
chat ID, step 2 immediately sends a "✅ Alert Activated" message on
Telegram. If that confirmation does **not** arrive, the token or the
chat ID is wrong (or the user never pressed /start on the bot).

## Cross-device sync (2027-01-01)

One alert per pair **per user**, not per device. The alert belongs to
the Telegram chat ID (same on phone, PC and tablet), so setting the
same pair on a second device **updates** the alert instead of creating
a second one that would fire twice. Without a chat ID it falls back to
the device ID (per-device, as before).

- `GET /alerts?chatId=...&device_id=...` → `{ "status": "ok", "alerts": [...] }`
  with each alert's `exchange`, `symbol`, `alert_price`, `sync_price`,
  `note`, `triggered`, `lastPrice` and `updated_at` (ms, set on every
  set/move — the app uses it for last-write-wins between devices).
- `POST /set_alert` accepts `quiet: true` to skip the Telegram
  confirmation (used when the app re-sends an alert that was already
  activated, e.g. a sync re-push or a drag — the user must not get a
  second "Alert Activated" for a change they already made). It also
  returns `updated_at` so the app can align its clock to the server's.
- `POST /set_alert` with `price: 0` deletes the alert — the app now
  sends this when the user removes an alert or un-stars its pair, so
  the other devices drop it on their next sync (before 2027-01-01 a
  server alert could only be replaced, never deleted from the app).

## Favourites + lines sync (2027-01-01)

The starred pairs and their saved lines (sync line + ruler) follow the
user across devices too, like the alerts. One prefs blob per owner
(chat ID, else device ID), stored in `prefs.json` (or the `prefs` row
in Postgres):

- `GET /prefs?chatId=...&device_id=...` → `{ "status": "ok", "prefs": {...} }`
  with `favorites` (symbols), `lines` (sync-line price per symbol),
  `rulers` (ruler price per symbol) and `updated_at` (ms) — or `prefs: null`
  for a user with nothing stored yet.
- `POST /prefs` with `{ chatId, device_id, prefs: {...} }` stores the
  blob. Last-write-wins by `updated_at`: a stale push (older than what
  is stored) is ignored and answered with `ignored: true`, so a slow
  device cannot overwrite a newer change. The app pushes the whole blob
  on every change (star/un-star, line or ruler placed/moved — debounced)
  and pulls it on startup, when coming back to the app, and once a minute.

## Deploy on Render (important)

On 2026-12-22 the live service at `https://srazu-alert.onrender.com`
answered **404 "no-server"** — the service was not running at all,
so no alert could ever arrive even with the field-name fix.

To bring it back:
1. Push this `server/` folder to the GitHub repo `srazu-alert`
   (files: `index.js`, `package.json`, `alerts.json`).
2. In Render, check the service `srazu-alert`: it must be a **Web
   Service**, build command `npm install`, start command
   `npm start`, and it must be deployed from that repo. If the
   service was deleted or suspended, create it again.
3. After deploy, open `https://srazu-alert.onrender.com/health` —
   it must answer `{"status":"ok","active_alerts":0}`. If it still
   answers 404, Render has not deployed anything at that address.
4. Then set one alert from the app: you must receive the
   "✅ Alert Activated" Telegram message within seconds. No
   confirmation = the alert is not registered.

Note: on Render's free plan the service sleeps after ~15 minutes
without traffic, so alerts can be late. The paid plan (~$7/month)
keeps it awake — that is the cost the 9€/month alert subscription
is meant to cover.

## Database PostgreSQL (2027-01-01) — alerts survive restarts

Render's disk is ephemeral: alerts, trial counts and Pro grants saved
in the JSON files are lost on every restart/redeploy. With a Postgres
database they survive everything.

### Setup (una volta sola, su Render)

1. Render Dashboard → New → PostgreSQL. Name it e.g. `srazu-db`.
   The free plan lasts 90 days; after that it is about $6/month.
   (Cheaper alternative, no database: a persistent disk on the web
   service, ~$0.25/month for 1 GB mounted at `/data` — the server
   already writes the JSON files there when `RENDER` is set.)
2. Open the database → copy the **Internal Database URL**
   (starts with `postgres://...`).
3. Open the web service `srazu-bot` → Environment → add
   `DATABASE_URL` with that URL → redeploy.
4. After deploy, open `https://srazu-alert.onrender.com/health` —
   it must say `"db": "postgres"`. If it says `"db": "files"`,
   the database is not connected (wrong URL, or the database was
   not created) and the server is using the JSON files, which are
   lost on restart. `db_error` in the same answer says why.

### Come funziona

- One table, `srazu_state (key TEXT PRIMARY KEY, value JSONB)`,
  with three rows: `alerts`, `trials`, `pro_users`. The server
  keeps working in memory (the price checks are unchanged, still
  batched and in memory) and saves to the database on every change.
- On the first start with the database, the server copies whatever
  the JSON files hold into it, so nothing is lost switching over.
- Without `DATABASE_URL` the server works exactly as before, with
  the JSON files — and if the database cannot be reached at startup
  it falls back to the files instead of crashing.
- Deleting `DATABASE_URL` (or pointing it at a fresh empty
  database) starts over from the files.

## Free trial (5 alert gratis)

Il server registra chi ha usato la prova gratis in `trials.json`, per chat ID Telegram (oppure device ID se il chat ID non c'è): ogni nuovo alert impostato dall'app gratis conta 1, fino a 5. Al 6° il server risponde 403 `trial_exhausted` e non registra l'alert. Trascinare la linea dorata non conta mai. La build Pro invia `pro: true` e salta il controllo. L'app legge `GET /trial_status?chatId=...&device_id=...` all'avvio per allineare il suo contatore locale a quello del server.

## Pagamenti Stripe (niente Play Store)

L'app è una PWA: si installa da browser su Android e iOS e i pagamenti Pro
passano da Stripe, non da Google Play.

### Setup (una volta sola, sul tuo account Stripe)

1. Crea l'account su https://stripe.com (servono partita IVA / dati
   fiscali, documento e IBAN per ricevere i pagamenti).
2. Products → crea due prodotti abbonamento: €6/mese (ricorrente mensile)
   e €60/12 mesi (ricorrente annuale). Per ciascuno crea un Payment Link.
3. Copia i due link e mettili nell'app al posto di
   `UPGRADE_URL_MONTHLY` / `UPGRADE_URL_YEARLY` in cima ad `app.js`
   (versione gratis). L'app aggiunge da sola
   `?client_reference_id=<chat ID Telegram o device ID>` al link.
4. Developers → Webhooks → Add endpoint:
   URL `https://srazu-alert.onrender.com/stripe-webhook`, eventi
   `checkout.session.completed`, `customer.subscription.created`,
   `customer.subscription.updated`, `customer.subscription.deleted`
   e `invoice.paid`.
   Copia il "Signing secret" (inizia con `whsec_`).
5. Su Render, nelle Environment Variables del servizio, aggiungi
   `STRIPE_WEBHOOK_SECRET` con quel segreto e fai Redeploy.
   (STRIPE_SECRET_KEY serve solo se in futuro chiami le API di Stripe;
   per il webhook basta il segreto sopra.)

### Come funziona

- L'utente tocca Upgrade → paga con carta (o Apple Pay / Google Pay, che
  Stripe Checkout offre da solo) → Stripe chiama il webhook →
  il server scrive lo chat ID in `pro_users.json` → l'app, alla prossima
  apertura, legge `GET /trial_status` e vede `is_pro: true`: alert
  illimitati, senza più contare la prova.
- Se l'abbonamento viene cancellato, il webhook toglie l'utente da Pro.
  Come fa il server a sapere che il mese è finito? Stripe lo dice in due
  modi: manda `customer.subscription.deleted` quando l'abbonamento finisce,
  e a ogni rinnovo/cambio manda `customer.subscription.updated` e
  `invoice.paid` con la data di fine del periodo pagato
  (`current_period_end`). Il server la salva in `pro_users.json` e il
  controllo Pro scade da solo a quella data, anche se il webhook di
  cancellazione andasse perso (server addormentato, errore di rete).
  L'utente disdice quando vuole, ma resta Pro fino alla fine del mese già
  pagato; se il pagamento fallisce, Stripe riprova per qualche giorno e poi
  cancella l'abbonamento. Quanti utenti Pro ci sono si vede in
  `GET /health` (campo `pro_users`) o aprendo `pro_users.json`.
- Per testare gli alert illimitati con il tuo account, aggiungi il tuo
  chat ID Telegram in `pro_users.json`:
  `"chat:<il tuo chat ID>": { "since": "2026-12-26", "source": "manual" }`.
- La firma del webhook è verificata: senza `STRIPE_WEBHOOK_SECRET`
  l'endpoint risponde 400 e non registra niente.
