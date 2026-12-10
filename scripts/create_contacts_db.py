#!/usr/bin/env python3
"""
Create the Contacts database in Notion with the properties the contact sync expects.

Usage:
    export NOTION_TOKEN=...            # your integration secret
    python3 create_contacts_db.py <parent-page-link-or-id>

The integration must have access to the parent page (integration settings -> Access tab).
Only Python 3 is needed; no packages to install.
"""

import json
import re
import sys
import os
import urllib.error
import urllib.request

NOTION_VERSION = "2025-09-03"
TOKEN = os.environ.get("NOTION_TOKEN", "")


def opts(*names):
    return {"options": [{"name": n} for n in names]}


PROPERTIES = {
    # Copied to the phone
    "Name": {"title": {}},
    "Mobile": {"phone_number": {}},
    "Phone 2": {"phone_number": {}},
    "Email": {"email": {}},
    "Company": {"rich_text": {}},
    "Job Title": {"rich_text": {}},
    "Birthday": {"date": {}},
    "Address": {"rich_text": {}},   # or change to a Place property in Notion afterwards
    "Group": {"select": opts("Family", "Friends", "Work", "Clients", "Temple/Devotees", "Services")},
    "Sync to phone": {"checkbox": {}},
    # Notion only
    "Status": {"select": opts("To review", "Active", "Archived")},
    "How we met": {"rich_text": {}},
    "City": {"rich_text": {}},
    "Tags": {"multi_select": {}},
    "Last contacted": {"date": {}},
    "Follow up on": {"date": {}},
    "Instagram": {"url": {}},
    "LinkedIn": {"url": {}},
    # Managed by the sync
    "Google ID": {"rich_text": {}},
    "Last synced": {"date": {}},
    "Source": {"select": opts("Notion", "Phone")},
}


def page_id_from(arg):
    m = re.search(r"([0-9a-f]{32})", arg.replace("-", ""))
    if not m:
        sys.exit("Couldn't find a page ID in that link.")
    return m.group(1)


def main():
    if not TOKEN:
        sys.exit("Set NOTION_TOKEN first (see the top of this file).")
    if len(sys.argv) != 2:
        sys.exit("Usage: python3 create_contacts_db.py <parent-page-link-or-id>")

    body = {
        "parent": {"type": "page_id", "page_id": page_id_from(sys.argv[1])},
        "title": [{"type": "text", "text": {"content": "Contacts"}}],
        "icon": {"type": "emoji", "emoji": "📇"},
        "initial_data_source": {"properties": PROPERTIES},
    }
    req = urllib.request.Request(
        "https://api.notion.com/v1/databases",
        data=json.dumps(body).encode(),
        method="POST",
        headers={"Authorization": f"Bearer {TOKEN}", "Notion-Version": NOTION_VERSION,
                 "Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            db = json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        sys.exit(f"Notion said no ({e.code}): {e.read().decode(errors='ignore')[:400]}\n"
                 "Check the token, and that the integration has access to that page.")

    print("Created Contacts database:", db.get("url"))
    for ds in db.get("data_sources", []):
        print("Data source ID (the sync needs this):", ds.get("id"))


if __name__ == "__main__":
    main()
