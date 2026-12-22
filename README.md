# Liar's Table

A real-time multiplayer bluffing card game for 2–4 players. Create a room, send the link, and everyone plays from their own browser. No accounts needed.

It runs on **Cloudflare Workers** (free plan is enough). A Worker serves the page, and a Durable Object runs every room: it shuffles, deals, checks every move and fires the revolver. Each player only ever receives their own cards. Rooms are saved, so games carry on through redeploys.

## Deploy from GitHub

### 1. Put these files on GitHub

1. On github.com, click **+** → **New repository**. Name it `liars-table`, leave everything else as is, and click **Create repository**.
2. On the new repository's page, click **uploading an existing file**.
3. Unzip the download, open the `liars-table` folder, select **everything inside it** (not the folder itself) and drag it onto the page. `wrangler.json` and `package.json` must end up at the top level of the repository.
4. Click **Commit changes**.

### 2. Connect it to Cloudflare

1. Log in at dash.cloudflare.com (a free account works).
2. Go to **Workers & Pages** → **Create application** → **Import a repository** (click **Get started**).
3. Connect your GitHub account if asked, then pick the `liars-table` repository.
4. Check the settings:
   - **Project name:** `liars-table` (it must match `"name"` in `wrangler.json`)
   - **Build command:** leave empty
   - **Deploy command:** `npx wrangler deploy` (the default; if the field isn't shown, it's already set)
   - **Root directory:** leave as `/`
5. Click **Save and Deploy**.

If the page asks for a **Framework preset** or **Build output directory**, you're in the Pages setup, which can't run this game. Go back and use **Import a repository** under Workers.

When the build finishes, Cloudflare shows your game's address, like `https://liars-table.YOUR-NAME.workers.dev`. Open it, enter your name, press **Create room** and send the invite link.

### 3. Updating

Change a file on GitHub (or upload a new version) and commit. Cloudflare rebuilds and redeploys automatically. Games in progress carry on, and players' pages reload themselves onto the new version.

## Optional: your own domain

If your domain is on Cloudflare: **Workers & Pages** → **liars-table** → **Settings** → **Domains & Routes** → **Add** → **Custom domain**. Enter something like `liars.yourdomain.com`.

## Troubleshooting

- **"The name in your Wrangler configuration file must match the name of your Worker":** make the project name in Cloudflare and `"name"` in `wrangler.json` the same. Cloudflare may also open a pull request on your repository that fixes it; merge it.
- **"Missing entry-point" or "Missing Wrangler configuration file":** the files ended up inside a subfolder on GitHub. Move them to the top level, or set **Root directory** to that subfolder under **Settings** → **Build**.
- **The page loads but rooms never connect:** it was published as plain files (for example with the dashboard's drag-and-drop upload) instead of from the repository. Use the steps above.
- **Build logs:** **Workers & Pages** → **liars-table** → **Deployments**, then open the latest build.
- **Daily limits:** the free plan has daily usage limits that reset at 00:00 UTC. Games among friends stay well inside them.

## Run it on your computer (optional)

Needs Node.js 20 or newer.

```bash
npm install
npm run dev     # http://localhost:8787
npm test        # plays thousands of random games and checks the rules hold
```

## How to play

- The deck has 21 cards: six each of A, K and Q, plus two Jokers and one Devil. Everyone gets 5.
- Each round has a target rank. On your turn, play 1–3 cards face down and claim they match the target. Jokers and the Devil count as any rank.
- Or call liar on the previous player. If any revealed card is wrong, the player who played them pulls the trigger. If they all match, the caller does. If the play was honest and the Devil is among them, every living player except the one who played it pulls the trigger. A Devil mixed into a lie is just a lie.
- A hit costs a life and reloads the gun. Lose every life and you're out. The last player standing wins.
- The host sets lives (1–5), chambers (2–8) and bullets (1–3) in the lobby, and can end a match at any time.
- In the lobby, everyone can change their name and pick an animal. Hold **🎙️ Hold to talk** (or the Space bar) to talk to the table live, like a walkie-talkie (up to 60 seconds at a time); let go to stop. Tap a sticker (👻 Boo, 🤥 Liar!, 👏 Good call, 😇 I never lie, 😏 Heheheh, 😡 Angry) to show it in the middle of the table (next to your name in the lobby); everyone hears it spoken.
- Turns go in the order of the lobby's player list. Seats are shuffled when players join and before each rematch; the host can drag players (or use ↑ ↓) to change it.

## Files

- `wrangler.json`: Cloudflare settings (Worker, page files, Durable Object)
- `src/worker.js`: the Worker and the `Hub` Durable Object (rooms, sessions, validation)
- `src/engine.js`: the game rules
- `public/index.html`: the whole browser client
- `test/engine.test.js`: rules test
