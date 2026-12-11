# Quote storage on Minato

The Node server requires Minato managed Postgres on the app's `default`
component. It reads Minato-injected `DATABASE_URL` and `PGSSLROOTCERT` (or the
URL's `sslrootcert`) at runtime, validates TLS with Minato's CA, and never needs
credentials in repository files or app `env`/`buildEnv`. The schema is created
idempotently before the server starts: `quotes` has an identity primary key,
stable SSO owner ID, quote body, and creation time, indexed by owner and ID.

After choosing a plan with the app owner, enable the database for `poc-minato`
through the Minato Database page or `minato_enable_database` (`shared` is the
low-cost default). **The plan family cannot be changed after provisioning.**
Wait for Database status `Ready` before deploying the repository changes through
Minato. No SQL access switch is needed: the app connects with injected runtime
credentials. Database provisioning and deploying this code are separate actions.

Run `npm ci` and `npm test` locally. These tests use an in-memory SQL fake;
they do not exercise a real Postgres database, TLS, or startup migration. Before
deploying, validate startup against a disposable Postgres 16 database with the
managed CA configuration, checking the `quotes` table/index creation and a
second startup with existing data. The earlier page had two static quotes
(this version adds a third), not browser-local quote storage; there is no
client-side quote data to migrate from that version. Quotes added after this
change are stored in Postgres. Listing uses 100-row pages; **Load older quotes** retrieves
older rows for the signed-in owner.

After the owner approves the database plan and deployment, verify the live SSO
trust boundary, not just locally supplied identity headers: open the deployed
app via its Minato hostname as account A and account B in separate signed-in
sessions. Save a distinct quote for each, reload both, and confirm neither
account sees the other's quote (including older pages). Confirm requests without
gateway identity cannot access quotes through the supported public route, and
that the app cannot be reached through an alternate public path that bypasses
the SSO gateway. Do not treat direct local requests with manually set
`x-auth-oid` as evidence of live isolation: the gateway must strip client-supplied
identity headers and stamp the authenticated user. Check this with the platform
owner through the supported gateway route rather than direct cluster access.
Restart or scale the app using Minato controls, then reload both accounts and
verify quotes persist. A real Postgres integration test and these live checks
remain outstanding until an approved database and deployment are available.
