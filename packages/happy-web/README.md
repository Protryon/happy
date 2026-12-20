# Happy web

Use a browser to open the Happy CLI sessions on your computers. The portal talks directly to the same relay as Android. The web server serves the application files. You can run it on another host without installing the CLI there.

## Run the portal

From the repository root, with Node.js 22 and pnpm 10.11, run the following commands.

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm --filter @slopus/happy-wire build
pnpm --filter happy-web build
pnpm --filter happy-web start
```

Open [localhost on port 8080](http://localhost:8080). The default relay is `https://api.cluster-fluster.com`, the same default as this fork's Android app. Set `HAPPY_SERVER_URL` when starting the server to choose a different relay.

```sh
HAPPY_SERVER_URL=https://relay.example.org PORT=8080 pnpm --filter happy-web start
```

1. Check the server shown at the top of the sign-in page. The gear changes the relay for this browser. Use the same relay as your phone and computer.
2. Choose **Login with mobile app**. In Happy on your phone, go to **Settings → Account → Link New Device** and scan the QR code. You can also restore from a backup key. Create account requires a server that allows registration.
3. Open a chat from the sidebar or choose **New session**. Inactive chats are under **Show archived**. The machine must be online to start or resume work.

Use a trusted browser profile. The app saves the account key and authentication token in this origin's browser storage. **Settings → Account → Logout** clears the saved login. A login is bound to its relay. Sign out before switching servers. Browser overrides take precedence over the hosted default until reset.

## Host with Docker

The [web-image workflow](../../.github/workflows/web-image.yml) builds a `linux/amd64` image on pushes to `main` that change the portal, shared wire package, Docker inputs, workspace manifests or workflow. It starts the image with external networking disabled and checks a chat link, runtime relay configuration and the browser bundles. After those checks pass on `main`, it publishes `ghcr.io/<owner>/happy-web:sha-<short>` and `:latest`. Manual runs on other branches only build and test.

To run the image from this fork, use the command below. Pin the `sha-<short>` tag from a successful run for a reproducible deployment.

```sh
docker run --rm -p 127.0.0.1:8080:8080 \
  -e HAPPY_SERVER_URL=https://relay.example.org ghcr.io/protryon/happy-web:latest
```

To build and check the image locally, run these commands from the repository root.

```sh
docker build -f Dockerfile.web -t happy-web .
bash packages/happy-web/scripts/test-image.sh happy-web
```

For remote access, put the portal behind HTTPS at the root of its own origin. The browser needs a secure context for Web Crypto. Localhost works for development. Use HTTPS for a remote relay and allow browser connections to its HTTP API and Socket.IO endpoint at `/v1/updates`.

To use a static host, set `EXPO_PUBLIC_HAPPY_SERVER_URL` during the build and serve `packages/happy-web/dist/`. Route browser navigation such as `/session/<id>` to `index.html`, preserve static asset paths, and serve WebAssembly as `application/wasm`. The supplied Node server handles these details and can change the default relay at startup without rebuilding.

## Develop and test

After installing dependencies and building `@slopus/happy-wire`, run `pnpm web` for the local Expo development server. Use `EXPO_PUBLIC_HAPPY_SERVER_URL` for a different development relay. The development and production web commands leave the CLI and daemon alone.

```sh
pnpm --filter happy-web typecheck
pnpm --filter happy-web test
pnpm --filter happy-web build
pnpm --filter happy-web exec playwright install chromium
pnpm --filter happy-web test:relay
```

The last command needs Bash, a Rust toolchain, PostgreSQL's `initdb` and `pg_ctl` on PATH, and the system libraries for Playwright Chromium. Run it as a regular user. It builds the Rust relay, migrates a temporary local database with a private Unix socket, and starts a loopback relay on a free port. It uses generated account and message keys, simulated machine and session RPC replies, and a fresh browser profile. External browser requests are blocked. The runner removes its database and stops its own child processes on exit.

The browser check covers QR approval, key restore, recovery from a damaged saved login, logout across tabs, encrypted sends, login selection, live Codex models, effort, subagents, Stop retry, and resume-on-send. It also checks code selection, settings links and scroll position in a 227-message chat whose expanded run grows as older history arrives.

Chromium is the default. To check the same flow in Firefox and WebKit, install their Playwright browsers and system libraries, then run each separately.

```sh
pnpm --filter happy-web exec playwright install firefox webkit
HAPPY_TEST_BROWSER=firefox pnpm --filter happy-web test:relay
HAPPY_TEST_BROWSER=webkit pnpm --filter happy-web test:relay
```

## Source and compatibility

This package restores the browser client from `packages/happy-app` at [b5acacffc](https://github.com/slopus/happy/tree/b5acacffc1a6b1a8643c565e1b8a14aa8369ea81/packages/happy-app), the parent of the public removal in `e46a907d2`. It keeps the MIT license and the original Expo Router and React Native Web application. Android and iOS remain native packages.

The port targets the CLI and Rust relay in this fork. It follows the applicable Android changes through the fork point `9b126ccf5` and the subsequent Android changes through `65f7f02c2`.

| Area | Browser behavior |
| --- | --- |
| History | Lists sessions in pages, refreshes changes incrementally, and opens the latest 200 messages within a 4 MiB encrypted data budget. Older pages use a 2 MiB budget. |
| Tool calls | **Group Tool Calls** groups work by turn and nests consecutive tool calls. A manual choice survives live messages, backgrounding and earlier history loads while that chat is open. |
| Model selection | Takes the Codex model and effort catalog from the session or machine, with local fallbacks including GPT-6.3 Astra and Persistent. Supports newer Claude and Antigravity choices. |
| Logins | Lists the harness logins published by the selected computer. Picks are scoped to the machine and harness. Supported idle chats can switch login. Forks, new worktree tabs and copied resume commands carry the source login. |
| Running work | Shows active subagents, enables Stop again after ten seconds of continued activity, and resumes eligible disconnected chats on send, including Antigravity. |
| Reading | Supports text selection, settings links and buttons, YAML front matter, and syntax highlighting in a worker. New files appear as numbered code listings. Large code blocks stay readable as plain text. |

Native Happy Cloud onboarding, Tailcat connections to Happy Agent, purchases, push notifications and voice are outside this web port. Legacy social and artifact feeds removed from this fork's relay are omitted from normal startup and navigation. Model availability, account switching and resume depend on the connected CLI's capabilities.
