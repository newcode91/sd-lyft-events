# SD Event Radar (San Diego Lyft Driver PWA)

A mobile-first Progressive Web App (PWA) built for driving Lyft in the San Diego area (**Coronado → Carlsbad**, **Pacific Ocean → 25 miles East**).

## Features
- **Single 7-Day List Separated by Date:** Today at the top (first upcoming event #1), followed by the next 6 days below.
- **Red Alert for Soon-to-Be-Over Events:** Events ending within 60 minutes turn **red** so you can spot pickup rushes immediately without tapping extra tabs.
- **Dark Mode by Default:** Starts in dark mode (great for night driving) with a 1-tap `☀️` / `🌙` toggle in the header.
- **One-Tap Waze Navigation:** Tapping any venue address opens **Waze** directly with turn-by-turn navigation.
- **3,000+ Attendees Default + Hotspot Checkbox:** Shows major 3,000+ venues & major street fairs by default, with a checkbox to also include smaller Lyft hotspots (**House of Blues, Observatory North Park, Humphreys, The Sound, SOMA, Music Box, Belly Up, Balboa Theatre, The Magnolia**).
- **Zero Refetch on Page Refresh:** Events are fetched once per day at **6:00 AM Pacific Time** by GitHub Actions and stored locally in `localStorage` on your phone.
- **6:00 AM Cancellation & Time-Change Verification:** Cancelled events stay visible with a **strikethrough** line across the event info; time changes show a **Time Changed** badge with the old time struck through.
- **Major Free Street Fairs Included:** Automatically tracks recurring non-ticketed mega-fairs like **Encinitas Holiday & Spring Street Fairs**, **Carlsbad Village Faire**, **Ocean Beach Street Fair**, **Adams Avenue Street Fair**, **Little Italy Festa**, **San Diego Pride**, and **Balboa Park December Nights** (`data/street-fairs.json`).

---

## Step-by-Step Setup: Ticketmaster API Key & GitHub Actions (6:00 AM Daily Updates)

### Part 1: Get Your Free Ticketmaster API Key
1. Go to [developer.ticketmaster.com](https://developer.ticketmaster.com/) and click **Get Your Free API Key** (create a free account).
2. Sign in → click your profile name (top right) → **My Apps**.
3. Open the default app (or click **Add a New App**).
4. Copy the **Consumer Key** — that string is your `TICKETMASTER_API_KEY`.

### Part 2: Push `sd-lyft-events` to Its Own GitHub Repository
1. On GitHub, click **New repository** → name it `sd-lyft-events` → click **Create repository** (leave it empty, no README).
2. Open PowerShell inside `c:\Angel\Source\DeveloperUtilities\sd-lyft-events` and run:
   ```powershell
   git init -b main
   git add .
   git commit -m "Initial SD Event Radar PWA"
   git remote add origin https://github.com/<YOUR_GITHUB_USERNAME>/sd-lyft-events.git
   git push -u origin main
   ```

### Part 3: Add `TICKETMASTER_API_KEY` & Enable GitHub Actions + Pages
1. **Add the API Key Secret:**
   - In your GitHub repo, go to **Settings → Secrets and variables → Actions**.
   - Click **New repository secret**.
   - **Name:** `TICKETMASTER_API_KEY`
   - **Secret:** *(paste your Ticketmaster Consumer Key)*
   - Click **Add secret**.
2. **Allow the 6:00 AM Action to save `events.json` back to the repo (so it can detect cancellations the next morning):**
   - Go to **Settings → Actions → General**.
   - Scroll down to **Workflow permissions** → select **Read and write permissions** → click **Save**.
3. **Enable GitHub Pages:**
   - Go to **Settings → Pages**.
   - Under **Build and deployment → Source**, choose **GitHub Actions**.
4. **Run Your First Live Fetch Right Now:**
   - Click the **Actions** tab at the top of your repo.
   - Click **Daily 6 AM San Diego Event Verification & Deploy** on the left.
   - Click **Run workflow** → **Run workflow**.
   - Wait ~30 seconds for both jobs (`fetch-and-verify` and `deploy`) to turn green. Your live URL will appear right in the workflow summary (typically `https://<YOUR_GITHUB_USERNAME>.github.io/sd-lyft-events/`).

> From then on, GitHub runs automatically every morning at **6:00 AM Pacific Time** — no webhooks or PC needed!

### Part 4: Install on Your Android Phone
1. Open `https://<YOUR_GITHUB_USERNAME>.github.io/sd-lyft-events/` in **Chrome on Android**.
2. Tap the **⋮ menu** → **Add to Home screen** (or **Install app**).
3. Open **SD Events** from your home screen.

---

## Testing Locally on Your PC (Optional)

```powershell
# 1. Test with LIVE Ticketmaster + Venue data on your PC:
cd c:\Angel\Source\DeveloperUtilities\sd-lyft-events
$env:TICKETMASTER_API_KEY = "PASTE_YOUR_CONSUMER_KEY_HERE"
node scripts/fetch-events.mjs
node scripts/serve-local.mjs
# Open http://127.0.0.1:4173

# 2. Or preview sample demo data without an API key:
node scripts/fetch-events.mjs --demo
node scripts/serve-local.mjs
```
