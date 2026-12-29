"""Public RSS/Atom news digest to Telegram. No target scanning or testing."""
import hashlib
import json
import logging
import os
from pathlib import Path
import sys
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET

logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
LIMIT = 2_000_000
TIMEOUT = 15
STATE = Path("state.json")


def https_url(value):
    parts = urllib.parse.urlsplit(value)
    return parts.scheme == "https" and bool(parts.hostname) and not parts.username and not parts.password


def fetch(url):
    if not https_url(url):
        raise ValueError("HTTPS required")
    req = urllib.request.Request(url, headers={"User-Agent": "PublicNewsDigest/1.0", "Accept": "application/rss+xml, application/atom+xml, application/xml, text/xml"})
    with urllib.request.urlopen(req, timeout=TIMEOUT) as response:
        if not https_url(response.geturl()):
            raise ValueError("Unexpected redirect")
        data = response.read(LIMIT + 1)
    if len(data) > LIMIT:
        raise ValueError("Feed too large")
    return data


def local_name(tag):
    return tag.rsplit("}", 1)[-1]


def child_text(node, names):
    for name in names:
        for child in node:
            if local_name(child.tag) == name and child.text:
                return child.text.strip()
    return ""


def parse_feed(data, source):
    if b"<!DOCTYPE" in data.upper() or b"<!ENTITY" in data.upper():
        raise ValueError("Unsupported XML declaration")
    root = ET.fromstring(data)
    if local_name(root.tag) not in {"rss", "feed", "RDF"}:
        raise ValueError("Unsupported feed")
    entries = []
    for node in root.iter():
        if local_name(node.tag) not in {"item", "entry"}:
            continue
        title = child_text(node, ["title"])
        link = child_text(node, ["link"])
        if not link:
            for child in node:
                if local_name(child.tag) == "link" and child.get("rel", "alternate") == "alternate":
                    link = child.get("href", "")
                    break
        if not title or not https_url(link):
            continue
        identity = child_text(node, ["guid", "id"]) or link
        key = hashlib.sha256(f"{source}:{identity}".encode()).hexdigest()
        entries.append({"key": key, "title": title, "link": link})
    if not entries:
        raise ValueError("No readable entries")
    return entries


def send_telegram(token, chat_id, message):
    endpoint = f"https://api.telegram.org/bot{token}/sendMessage"
    body = json.dumps({"chat_id": chat_id, "text": message, "link_preview_options": {"is_disabled": True}}).encode()
    request = urllib.request.Request(endpoint, data=body, headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(request, timeout=TIMEOUT) as response:
            result = json.load(response)
        if not result.get("ok"):
            raise RuntimeError("Telegram rejected message")
    except Exception:
        # Never log the exception, since its URL can contain a bot secret.
        raise RuntimeError("Telegram send failed; verify token, chat ID and access") from None


def load_state():
    if not STATE.exists():
        return {}
    result = json.loads(STATE.read_text(encoding="utf-8"))
    if not isinstance(result, dict):
        raise ValueError("Invalid state")
    return result


def save_state(state):
    tmp = STATE.with_suffix(".tmp")
    tmp.write_text(json.dumps(state, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    tmp.replace(STATE)


def matches(title, keywords):
    return not keywords or any(word.casefold() in title.casefold() for word in keywords)


def process_feed(source, state, notify, fetcher=fetch):
    name = source["name"]
    entries = parse_feed(fetcher(source["url"]), name)
    previous = state.get(name)
    if previous is None:
        # Start from current articles; do not dump old news on first run.
        state[name] = [entry["key"] for entry in entries]
        save_state(state)
        return 0
    known = set(previous)
    new = [entry for entry in reversed(entries) if entry["key"] not in known]
    count = 0
    for entry in new:
        if matches(entry["title"], source.get("keywords", [])):
            notify(f"📰 {name}\n{entry['title'][:700]}\n{entry['link'][:2000]}\n\nПубличная новость. Проверь условия программы в официальном источнике.")
            count += 1
        known.add(entry["key"])
        previous.append(entry["key"])
        state[name] = previous[-2000:]
        save_state(state)
    return count


def main():
    token, chat_id = os.getenv("TELEGRAM_BOT_TOKEN"), os.getenv("TELEGRAM_CHAT_ID")
    if not token or not chat_id:
        sys.exit("Set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID")
    sources = json.loads(Path("feeds.json").read_text(encoding="utf-8"))
    state = load_state()
    if "--test-message" in sys.argv:
        send_telegram(token, chat_id, "✅ Бот новостей подключён.")
        return
    failed = False
    for source in sources:
        try:
            count = process_feed(source, state, lambda message: send_telegram(token, chat_id, message))
            logging.info("%s: %d new messages", source["name"], count)
        except Exception as exc:
            logging.error("%s: %s", source["name"], type(exc).__name__)
            failed = True
    if failed:
        sys.exit(1)


if __name__ == "__main__":
    main()
