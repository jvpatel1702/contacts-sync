# Contact Sync: Notion → Google Contacts → your phone

Keep your contacts in Notion, with as much detail as you like, and get a clean copy on your phone automatically.

- **Notion is the main list.** Contacts with **Sync to phone** ticked are copied to Google Contacts every 5 minutes, and from there to your phone.
- **Unticked, Archived or deleted contacts are removed from your phone.** Edits made in Notion always win.
- **Contacts saved quickly on your phone** come into Notion as **Status: To review**, **Source: Phone**, so nothing gets lost.
- **Photos come from your phone.** A contact's phone photo becomes its Notion page icon and cover (set a Gallery view's card preview to **Page cover** to see faces), and fills an optional **Photo** Files property, and stays updated when you add or change it on the phone.
- **Groups become Google labels.** Only phone-relevant fields are copied: name, phones, email, company, job title, birthday and address. Everything else stays in Notion.

## Setup

### 1. Create the Notion database
Give your Notion integration access to the page where the database should live (integration settings → **Access**), then run:
```
export NOTION_TOKEN=your_notion_secret
python3 scripts/create_contacts_db.py <link-to-parent-page>
```
Keep the **data source ID** it prints. Then, in Notion, add your views (Active, To review, Follow ups, By group) and an optional **Related** relation.

### 2. Google access (one time, about 20 minutes)
1. Go to [console.cloud.google.com](https://console.cloud.google.com) and create a project, e.g. "Contact Sync".
2. Under **APIs & Services → Library**, search for **People API** and click **Enable**.
3. Set up **Google Auth Platform** (the OAuth consent screen): app name, your email, audience **External**.
   Then, under **Audience**, click **Publish app** so it shows **In production**.
   ⚠️ If you skip publishing, Google expires your access after 7 days and the sync stops.
4. Under **Clients → Create client**, choose type **Web application** and add this authorized redirect URI:
   `https://developers.google.com/oauthplayground`
   Copy the **Client ID** and **Client secret**.
5. Open [developers.google.com/oauthplayground](https://developers.google.com/oauthplayground):
   - Click the ⚙️ icon, tick **Use your own OAuth credentials**, and paste the client ID and secret.
   - In the box on the left, enter the scope `https://www.googleapis.com/auth/contacts`, then click **Authorize APIs**.
   - Sign in with the Google account your phone uses. Google will warn that the app is unverified, because it's your own app: click **Advanced → Go to … (unsafe)** and allow access.
   - Click **Exchange authorization code for tokens** and copy the **Refresh token**.

### 3. Deploy the Worker
Use either method:
- **Dashboard:** Workers & Pages → Create → Hello World → Edit code → paste `src/worker.js` → Deploy.
  Then, under **Settings → Triggers → Cron Triggers**, add `*/5 * * * *`.
- **From GitHub:** connect the repo under the Worker's **Settings → Build** (`wrangler.toml` already sets the cron schedule).

### 4. Add settings
Under the Worker's **Settings → Variables and Secrets**:

| Name | Type | Value |
|---|---|---|
| `NOTION_TOKEN` | Secret | Notion integration secret |
| `NOTION_DATA_SOURCE_ID` | Secret | from step 1 |
| `GOOGLE_CLIENT_ID` | Secret | from step 2 |
| `GOOGLE_CLIENT_SECRET` | Secret | from step 2 |
| `GOOGLE_REFRESH_TOKEN` | Secret | from step 2 |
| `APP_PASSCODE` | Secret | any passcode, which protects the manual run link |
| `DRY_RUN` | Text | `true` |

### 5. Dry run, then go live
1. Open `https://<your-worker>.workers.dev/run?key=<APP_PASSCODE>`. It lists what *would* happen and changes nothing.
2. If the list looks right, set `DRY_RUN` to `false`. From then on it syncs every 5 minutes, and you can open the same link to sync immediately.

**On iPhone:** make sure Google contacts are turned on under **Settings → Contacts → Accounts → (your Google account) → Contacts**.

## How it decides

| In Notion | On your phone |
|---|---|
| Sync to phone ✓, not Archived | Added, or updated when you edit it in Notion |
| Sync to phone unticked, or Status = Archived | Removed |
| Page deleted | Removed (at most 10 per run, as a safety guard) |
| (contact exists only on your phone) | Imported to Notion as *To review* with Sync to phone ✓ |

## Good to know
- **First run with an existing phone book:** every phone contact gets imported to Notion for review. To clean up your phone, untick or archive the contacts you don't want there.
- **Large lists sync in batches.** Cloudflare's free plan limits how many requests one run can make, so about 15 changes go through per run and the rest follow on later runs.
- **Contacts removed from Google** go to Google Contacts' Trash for 30 days, so you can restore them if needed.
- **Address** can be a Text or a Place property. With Place, addresses go to your phone, but contacts imported from your phone arrive without one, because Notion only accepts a Place with map coordinates.
- **Updates never remove phone data Notion can't hold:** labels, a 3rd+ phone number, extra emails, birthdays without a year. Clearing a field in Notion also leaves the phone's value in place; delete it on the phone if you want it gone.
- **Name parts (optional):** add Text properties **Prefix**, **First Name**, **Middle Name**, **Last Name**, **Suffix** and **Nickname**. **Name** holds just the person's name; **Prefix** and **Suffix** live only in their own properties. **Name always wins:** when you edit Name and the parts no longer spell it, the next sync rebuilds them: the first word becomes **First Name**, the last word **Last Name**, and everything in between **Middle Name** ("Achutya Ram Prabhu" → Achutya / Ram / Prabhu). Prefix and Suffix are kept as they are. The new parts are written back to Notion and sent to the phone. Contacts whose parts already spell their Name are left alone. Contacts imported from the phone get the parts from the phone's own fields, with any prefix or suffix kept out of Name.

## License
MIT
