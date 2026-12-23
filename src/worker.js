// Notion -> Google Contacts sync (Cloudflare Worker, runs on a timer)
//
// Notion is the main list. Every run:
//   1. Contacts in Notion with "Sync to phone" ticked (and not Archived) are created/updated in Google.
//      Unticked or Archived contacts are removed from Google. Edits in Notion win.
//   2. Contacts deleted from Notion are removed from Google (max 10 per run, as a safety guard).
//   3. Contacts that exist only in Google (e.g. saved quickly on the phone) are imported into Notion
//      as Status "To review", Source "Phone".
//   4. Photos flow the other way: a contact's phone photo becomes its Notion page icon, and is
//      kept up to date when the photo is added or changed on the phone.
//
// Settings (Worker -> Settings -> Variables and Secrets):
//   NOTION_TOKEN, NOTION_DATA_SOURCE_ID                       (Secret)
//   GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN (Secret)
//   APP_PASSCODE    (Secret) protects the manual /run link
//   DRY_RUN         (Text)   "true" = only report what would happen; set to "false" to sync for real

const NOTION_VERSION = "2025-09-03";
const PEOPLE = "https://people.googleapis.com/v1/";
const PERSON_FIELDS = "names,phoneNumbers,emailAddresses,organizations,birthdays,addresses,memberships,clientData,metadata,photos,nicknames";
const UPDATE_FIELDS = "names,nicknames,phoneNumbers,emailAddresses,organizations,birthdays,addresses,memberships,clientData";
// Optional Notion text properties for the parts of a name, and the Google field each one fills
const NAME_PARTS = { Prefix: "honorificPrefix", "First Name": "givenName", "Middle Name": "middleName", "Last Name": "familyName", Suffix: "honorificSuffix" };
const KEY = "notionPageId";          // marker stored on each Google contact the sync manages
const HASH = "notionHash";           // fingerprint of the Notion fields last copied to the phone
const CALL_BUDGET = 44;              // Cloudflare free plan allows 50 outbound requests per run
const MAX_ORPHAN_DELETES = 10;

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(sync(env).then((r) => console.log(JSON.stringify(r))));
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== "/run") return new Response("Contact sync is running on a schedule.\n");
    if (!env.APP_PASSCODE || url.searchParams.get("key") !== env.APP_PASSCODE) {
      return new Response("Wrong passcode\n", { status: 401 });
    }
    try {
      return Response.json(await sync(env), { headers: { "cache-control": "no-store" } });
    } catch (e) {
      return Response.json({ error: e.message || String(e) }, { status: 500 });
    }
  },
};

// ---------------------------------------------------------------- sync
async function sync(env) {
  const missing = ["NOTION_TOKEN", "NOTION_DATA_SOURCE_ID", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_REFRESH_TOKEN"]
    .filter((k) => !env[k]);
  if (missing.length) throw new Error("Missing setting(s): " + missing.join(", "));

  const dry = env.DRY_RUN !== "false";
  const io = makeIO(env);
  const actions = [];
  const now = new Date().toISOString();

  const pages = await io.notionAll();
  const schema = (await io.schema()).properties || {};
  const addressType = schema.Address?.type || "rich_text";
  const hasPhotoProp = schema.Photo?.type === "files";     // optional "Photo" Files property
  const isText = (k) => schema[k]?.type === "rich_text";    // optional name-part / Nickname properties
  const nameProps = (c) => Object.fromEntries(
    [...Object.keys(NAME_PARTS).map((k) => [k, c.parts[k]]), ["Nickname", c.nickname]]
      .filter(([k]) => isText(k)).map(([k, v]) => [k, rt(v)]));
  // Name parts only (not Nickname), for writing rebuilt parts back to Notion
  const namePartProps = (c) => Object.fromEntries(
    Object.keys(NAME_PARTS).filter((k) => isText(k)).map((k) => [k, rt(c.parts[k])]));
  const photoProps = (url) => (hasPhotoProp
    ? { Photo: { files: url ? [{ name: "photo.jpg", type: "external", external: { url } }] : [] } } : {});
  await io.googleLogin();
  const people = await io.googleAll();
  const groups = await io.groupMap();

  const byRes = new Map(people.map((p) => [p.resourceName, p]));
  const pageIds = new Set(pages.map((p) => p.id));
  const linked = new Set();
  const room = () => io.calls() < CALL_BUDGET;

  // Runs one action; an error is recorded on that action and the run carries on
  const attempt = async (action, fn) => {
    actions.push(action);
    if (dry) return;
    try { await fn(); } catch (e) { action.error = e.message; }
  };

  // 1. Notion -> Google
  for (const page of pages) {
    const c = readNotion(page);
    if (c.googleId) linked.add(c.googleId);
    const want = c.sync && c.status !== "Archived" && !!c.name;
    // Name wins: if Name was edited and the name parts no longer spell it, rebuild the parts
    // from Name, so editing one field is enough. The new parts are written back to Notion below.
    const rebuildParts = want && hasParts(c) && partsCore(c.parts) !== coreName(c.name, c.parts);
    if (rebuildParts) c.parts = splitName(c.name, c.parts);
    const g = c.googleId ? byRes.get(c.googleId) : null;
    const owner = g ? clientValue(g) : "";
    if (owner && owner !== c.id && pageIds.has(owner)) {
      actions.push({ do: "duplicate ignored", name: c.name,
        note: "Another Notion page is linked to the same phone contact. Delete one of the two pages." });
      continue;
    }
    const h = fingerprint(c);
    const changed = g && clientValue(g, HASH) !== h;

    if (want && !g) {
      if (!room()) break;
      await attempt({ do: "add to phone", name: c.name }, async () => {
        const person = await io.createPerson(await toPerson(c, groups, io, h));
        await io.updatePage(c.id, {
          "Google ID": rt(person.resourceName), "Last synced": date(now),
          ...(c.source ? {} : { Source: { select: { name: "Notion" } } }),
          ...(rebuildParts ? namePartProps(c) : {}),
        });
      });
    } else if (want && g && changed) {
      if (!room()) break;
      await attempt({ do: rebuildParts ? "update on phone (name parts rebuilt from Name)" : "update on phone", name: c.name }, async () => {
        await io.updatePerson(g, merge(g, await toPerson(c, groups, io, h), c), UPDATE_FIELDS);
        await io.updatePage(c.id, { "Last synced": date(now), ...(rebuildParts ? namePartProps(c) : {}) });
      });
    } else if (!want && c.googleId) {
      if (!room()) break;
      await attempt({ do: g ? "remove from phone" : "clear stale Google ID", name: c.name }, async () => {
        if (g) await io.deletePerson(g.resourceName);
        await io.updatePage(c.id, { "Google ID": rt(""), "Last synced": date(now) });
      });
    }
  }

  // 2. Deleted in Notion -> remove from Google
  const orphans = people.filter((p) => {
    const id = clientValue(p);
    return id && !pageIds.has(id) && !linked.has(p.resourceName);
  });
  if (orphans.length > MAX_ORPHAN_DELETES) {
    actions.push({ do: "SKIPPED removals", note: `${orphans.length} phone contacts look deleted in Notion; more than ${MAX_ORPHAN_DELETES}, so nothing was removed. Check before raising the limit.` });
  } else {
    for (const p of orphans) {
      if (!room()) break;
      await attempt({ do: "remove from phone (deleted in Notion)", name: displayName(p) },
        () => io.deletePerson(p.resourceName));
    }
  }

  // 3. Phone-only contacts -> Notion "To review"
  for (const p of people) {
    if (clientValue(p) || linked.has(p.resourceName)) continue;
    const c = fromPerson(p);
    if (!c.name) continue;
    if (!room()) break;
    await attempt({ do: "import to Notion for review", name: c.name }, async () => {
      const photo = photoOf(p);
      const page = await io.createPage(photo, {
        Name: { title: [{ text: { content: c.name } }] },
        Mobile: { phone_number: c.mobile || null },
        "Phone 2": { phone_number: c.phone2 || null },
        Email: { email: c.email || null },
        Company: rt(c.company), "Job Title": rt(c.jobTitle),
        // A Place address can only be written with map coordinates, so it's left for you to fill in
        ...(addressType === "rich_text" ? { Address: rt(c.address) } : {}),
        Birthday: c.birthday ? date(c.birthday) : { date: null },
        "Sync to phone": { checkbox: true },
        Status: { select: { name: "To review" } },
        Source: { select: { name: "Phone" } },
        "Google ID": rt(p.resourceName),
        "Last synced": date(now),
        ...photoProps(photo),
        ...nameProps(c),
      });
      // Fingerprint what Notion now holds, so the next run doesn't push it straight back
      const inNotion = {
        ...c, address: addressType === "rich_text" ? c.address : "", group: "",
        parts: Object.fromEntries(Object.keys(NAME_PARTS).map((k) => [k, isText(k) ? c.parts[k] : ""])),
        nickname: isText("Nickname") ? c.nickname : "",
      };
      await io.updatePerson(p, { clientData: [{ key: KEY, value: page.id }, { key: HASH, value: fingerprint(inNotion) }] }, "clientData");
    });
  }

  // 4. Phone photos -> Notion page icons
  for (const page of pages) {
    const g = byRes.get(readNotion(page).googleId);
    if (!g) continue;
    const want = photoOf(g);
    const have = page.icon?.type === "external" ? page.icon.external.url : "";
    const ours = have.includes("googleusercontent.com");
    const file = page.properties?.Photo?.files?.[0]?.external?.url || "";
    const cover = page.cover?.type === "external" ? page.cover.external.url : "";
    const iconOk = (want ? photoKey(want) === photoKey(have) : !ours)
      && (want ? photoKey(want) === photoKey(cover) : !cover.includes("googleusercontent.com"));
    const fileOk = !hasPhotoProp || (want ? photoKey(want) === photoKey(file) : !file.includes("googleusercontent.com"));
    if (iconOk && fileOk) continue;
    if (!room()) break;
    await attempt({ do: want ? "photo to Notion" : "remove photo in Notion", name: readNotion(page).name },
      () => io.setPhoto(page.id, want, photoProps(want)));
  }

  const done = io.calls() < CALL_BUDGET;
  return {
    mode: dry ? "DRY RUN (nothing changed; set DRY_RUN to false to sync)" : "synced",
    finished: done ? true : "partly: more changes remain and will continue on the next run",
    actions,
  };
}

// ---------------------------------------------------------------- mapping
function readNotion(page) {
  const p = page.properties || {};
  const text = (x) => (x?.rich_text || x?.title || []).map((t) => t.plain_text).join("").trim();
  return {
    id: page.id,
    name: text(p.Name),
    mobile: p.Mobile?.phone_number || "",
    phone2: p["Phone 2"]?.phone_number || "",
    email: p.Email?.email || "",
    company: text(p.Company),
    jobTitle: text(p["Job Title"]),
    birthday: p.Birthday?.date?.start || "",
    address: p.Address?.type === "place"
      ? (p.Address.place?.address || p.Address.place?.name || "")
      : text(p.Address),
    group: p.Group?.select?.name || "",
    sync: !!p["Sync to phone"]?.checkbox,
    status: p.Status?.select?.name || p.Status?.status?.name || "",
    source: p.Source?.select?.name || "",
    googleId: text(p["Google ID"]),
    parts: Object.fromEntries(Object.keys(NAME_PARTS).map((k) => [k, text(p[k])])),
    nickname: text(p.Nickname),
    lastSynced: p["Last synced"]?.date?.start || "",
  };
}

const hasParts = (c) => Object.values(c.parts || {}).some(Boolean);
const squash = (t) => String(t || "").replace(/\s+/g, " ").trim();
// The name the parts spell out, without Prefix and Suffix (those live in their own properties)
const partsCore = (parts) => squash(["First Name", "Middle Name", "Last Name"].map((k) => parts[k] || "").join(" "));
// Name without a Prefix at the start or Suffix at the end, if one was typed into Name too
function coreName(name, parts = {}) {
  let n = squash(name);
  const pre = squash(parts.Prefix), suf = squash(parts.Suffix);
  if (pre && n.toLowerCase().startsWith(pre.toLowerCase() + " ")) n = n.slice(pre.length + 1);
  if (suf && n.toLowerCase().endsWith(" " + suf.toLowerCase())) n = n.slice(0, -suf.length - 1);
  return squash(n.replace(/,$/, ""));
}
// Name -> parts: first word = First Name, last word = Last Name, everything between = Middle Name.
// Prefix and Suffix are kept from their own properties, never taken from Name.
function splitName(name, keep = {}) {
  const words = coreName(name, keep).split(" ").filter(Boolean);
  const parts = Object.fromEntries(Object.keys(NAME_PARTS).map((k) => [k, ""]));
  parts.Prefix = squash(keep.Prefix);
  parts.Suffix = squash(keep.Suffix);
  parts["First Name"] = words[0] || "";
  parts["Middle Name"] = words.length > 2 ? words.slice(1, -1).join(" ") : "";
  parts["Last Name"] = words.length > 1 ? words[words.length - 1] : "";
  return parts;
}

// Short fingerprint of the fields the sync copies; a change means the contact was edited in Notion
function fingerprint(c) {
  const vals = [c.name, c.mobile, c.phone2, c.email, c.company, c.jobTitle, c.birthday, c.address, c.group];
  // Name parts and nickname join the fingerprint only when used, so older fingerprints stay valid
  const extra = [...Object.values(c.parts || {}), c.nickname];
  if (extra.some((v) => String(v || "").trim())) vals.push(...extra);
  const str = JSON.stringify(vals.map((v) => String(v || "").trim()));
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16);
}

// Notion wins for the fields it holds, but an update never removes what Notion can't hold:
// labels, 3rd+ phone numbers, extra emails, year-less birthdays, and empty Notion fields.
function merge(g, person, c) {
  const out = { ...person };
  if (!hasParts(c) && (g.names?.[0]?.displayName || "") === c.name) out.names = g.names;
  if (!person.nicknames.length) out.nicknames = g.nicknames || [];
  out.phoneNumbers = [...person.phoneNumbers, ...(g.phoneNumbers || []).slice(2)];
  out.emailAddresses = [...person.emailAddresses, ...(g.emailAddresses || []).slice(1)];
  if (!person.organizations.length) out.organizations = g.organizations || [];
  if (!person.birthdays.length) out.birthdays = g.birthdays || [];
  if (!person.addresses.length) out.addresses = g.addresses || [];
  const seen = new Set();
  out.memberships = [...(g.memberships || []), ...person.memberships]
    .filter((m) => m.contactGroupMembership?.contactGroupResourceName)
    .filter((m) => !seen.has(m.contactGroupMembership.contactGroupResourceName) && seen.add(m.contactGroupMembership.contactGroupResourceName))
    .map((m) => ({ contactGroupMembership: { contactGroupResourceName: m.contactGroupMembership.contactGroupResourceName } }));
  return out;
}

async function toPerson(c, groups, io, hash) {
  const split = splitName(c.name);
  const memberships = [{ contactGroupMembership: { contactGroupResourceName: "contactGroups/myContacts" } }];
  if (c.group) {
    const res = await io.groupFor(groups, c.group);
    if (res) memberships.push({ contactGroupMembership: { contactGroupResourceName: res } });
  }
  const b = c.birthday.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return {
    names: [hasParts(c)
      ? Object.fromEntries(Object.entries(NAME_PARTS).map(([k, f]) => [f, c.parts[k] || ""]))
      : { givenName: split["First Name"], middleName: split["Middle Name"], familyName: split["Last Name"] }],
    nicknames: c.nickname ? [{ value: c.nickname }] : [],
    phoneNumbers: [c.mobile && { value: c.mobile, type: "mobile" }, c.phone2 && { value: c.phone2, type: "other" }].filter(Boolean),
    emailAddresses: c.email ? [{ value: c.email }] : [],
    organizations: c.company || c.jobTitle ? [{ name: c.company, title: c.jobTitle }] : [],
    birthdays: b ? [{ date: { year: +b[1], month: +b[2], day: +b[3] } }] : [],
    addresses: c.address ? [{ streetAddress: c.address }] : [],
    memberships,
    clientData: [{ key: KEY, value: c.id }, { key: HASH, value: hash }],
  };
}

function fromPerson(p) {
  const phones = (p.phoneNumbers || []).map((x) => x.value).filter(Boolean);
  const org = p.organizations?.[0] || {};
  const bd = p.birthdays?.find((x) => x.date?.year)?.date;
  const pad = (n) => String(n).padStart(2, "0");
  const c = {
    name: displayName(p) || phones[0] || p.emailAddresses?.[0]?.value || "",
    mobile: phones[0] || "", phone2: phones[1] || "",
    email: p.emailAddresses?.[0]?.value || "",
    company: org.name || "", jobTitle: org.title || "",
    birthday: bd ? `${bd.year}-${pad(bd.month)}-${pad(bd.day)}` : "",
    address: p.addresses?.[0]?.formattedValue || "",
    parts: Object.fromEntries(Object.entries(NAME_PARTS).map(([k, f]) => [k, p.names?.[0]?.[f] || ""])),
    nickname: p.nicknames?.[0]?.value || "",
  };
  // Prefix and Suffix go in their own properties, not in Name
  if ((c.parts.Prefix || c.parts.Suffix) && partsCore(c.parts)) c.name = partsCore(c.parts);
  return c;
}

// A real photo set on the phone (not Google's generated letter avatar), at a size good for an icon
function photoOf(p) {
  const ph = (p.photos || []).find((x) => x.metadata?.primary && !x.default && x.url);
  return ph ? ph.url.replace(/=s\d+(-[a-z]+)?$/, "") + "=s200" : "";
}
const photoKey = (url) => (url || "").split("=")[0];
const photoLooks = (url) => ({
  icon: { type: "external", external: { url } },
  cover: { type: "external", external: { url: photoKey(url) + "=s1000" } },  // sharper for the wide cover
});
const displayName = (p) => p.names?.[0]?.displayName || "";
const clientValue = (p, key = KEY) => (p.clientData || []).find((d) => d.key === key)?.value || "";
const rt = (s) => ({ rich_text: s ? [{ text: { content: String(s).slice(0, 2000) } }] : [] });
const date = (s) => ({ date: { start: s } });

// ---------------------------------------------------------------- API calls
function makeIO(env) {
  let n = 0, token = "";

  async function call(url, opts = {}, label = "") {
    n++;
    const r = await fetch(url, opts);
    const text = await r.text();
    const data = text ? JSON.parse(text) : {};
    if (!r.ok) throw new Error(`${label} failed (${r.status}): ${data.message || data.error?.message || data.error || text.slice(0, 200)}`);
    return data;
  }
  const notion = (path, method = "GET", body) => call("https://api.notion.com/v1/" + path, {
    method,
    headers: { Authorization: "Bearer " + env.NOTION_TOKEN, "Notion-Version": NOTION_VERSION, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  }, "Notion");
  const google = (path, method = "GET", body) => call(PEOPLE + path, {
    method,
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  }, "Google");

  return {
    calls: () => n,

    async notionAll() {
      const out = [];
      let cursor;
      do {
        const res = await notion(`data_sources/${env.NOTION_DATA_SOURCE_ID}/query`, "POST",
          { page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) });
        out.push(...res.results);
        cursor = res.has_more ? res.next_cursor : null;
      } while (cursor);
      return out;
    },
    schema: () => notion("data_sources/" + env.NOTION_DATA_SOURCE_ID),
    updatePage: (id, properties) => notion("pages/" + id, "PATCH", { properties }),
    createPage: (photo, properties) => notion("pages", "POST", {
      parent: { type: "data_source_id", data_source_id: env.NOTION_DATA_SOURCE_ID }, properties,
      ...(photo ? photoLooks(photo) : {}),
    }),
    // Photo as page icon (lists, mentions) and cover (Gallery "Page cover" preview), plus the Photo field
    setPhoto: (id, photo, properties) => notion("pages/" + id, "PATCH",
      { ...(photo ? photoLooks(photo) : { icon: null, cover: null }), properties }),

    async googleLogin() {
      const res = await call("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET,
          refresh_token: env.GOOGLE_REFRESH_TOKEN, grant_type: "refresh_token",
        }),
      }, "Google sign-in");
      token = res.access_token;
    },
    async googleAll() {
      const out = [];
      let pageToken;
      do {
        const qs = new URLSearchParams({ personFields: PERSON_FIELDS, pageSize: "1000", ...(pageToken ? { pageToken } : {}) });
        const res = await google("people/me/connections?" + qs);
        out.push(...(res.connections || []));
        pageToken = res.nextPageToken;
      } while (pageToken);
      return out;
    },
    async groupMap() {
      const res = await google("contactGroups?pageSize=1000");
      return new Map((res.contactGroups || []).filter((g) => g.groupType === "USER_CONTACT_GROUP").map((g) => [g.name, g.resourceName]));
    },
    async groupFor(groups, name) {
      if (groups.has(name)) return groups.get(name);
      const g = await google("contactGroups", "POST", { contactGroup: { name } });
      groups.set(name, g.resourceName);
      return g.resourceName;
    },
    createPerson: (person) => google("people:createContact?personFields=names", "POST", person),
    updatePerson: (existing, person, fields) =>
      google(`${existing.resourceName}:updateContact?updatePersonFields=${fields}&personFields=names`, "PATCH",
        { ...person, etag: existing.etag }),
    deletePerson: (resourceName) => google(`${resourceName}:deleteContact`, "DELETE"),
  };
}
