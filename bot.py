"""Public RSS/Atom news digest to Telegram. No target scanning or testing."""
import hashlib
import json
import logging
import os
from pathlib import Path
import sys
import re
from html.parser import HTMLParser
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
    req = urllib.request.Request(url, headers={"User-Agent": "PublicNewsDigest/1.0", "Accept": "application/rss+xml, application/atom+xml, application/xml, text/xml, text/html"})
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


def canonical_article_link(link):
    parts = urllib.parse.urlsplit(link)
    return urllib.parse.urlunsplit(("https", parts.netloc.lower(), parts.path.rstrip("/") or "/", "", ""))


def parse_feed(data, source, link_identity=False):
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
        identity = canonical_article_link(link) if link_identity else child_text(node, ["guid", "id"]) or link
        key = hashlib.sha256(f"{source}:{identity}".encode()).hexdigest()
        entries.append({"key": key, "title": title, "link": link})
    if not entries:
        raise ValueError("No readable entries")
    return entries


class NewsLinks(HTMLParser):
    """Read article labels and links from public editorial pages only."""
    def __init__(self, base, prefixes):
        super().__init__(convert_charrefs=True)
        self.base = base
        self.prefixes = prefixes
        self.current = None
        self.articles = {}

    def handle_starttag(self, tag, attrs):
        if tag != "a":
            return
        attrs = dict(attrs)
        link = urllib.parse.urljoin(self.base, attrs.get("href", ""))
        parts = urllib.parse.urlsplit(link)
        if not https_url(link) or parts.hostname != urllib.parse.urlsplit(self.base).hostname:
            return
        if not any(parts.path.startswith(prefix) and parts.path[len(prefix):].strip("/")
                   for prefix in self.prefixes):
            return
        link = canonical_article_link(link)
        self.current = (link, [attrs.get("aria-label", ""), attrs.get("title", "")])

    def handle_data(self, data):
        if self.current:
            self.current[1].append(data)

    def handle_endtag(self, tag):
        if tag != "a" or not self.current:
            return
        link, parts = self.current
        self.current = None
        title = " ".join(" ".join(parts).split())
        title = re.sub(r"\s*(read more|continue reading|read the post|learn more)\s*[→>–-]*$", "", title, flags=re.I).strip()
        if len(title) < 12:
            return
        if link not in self.articles or len(title) > len(self.articles[link]):
            self.articles[link] = title


def parse_news_page(data, source, page, prefixes):
    parser = NewsLinks(page, prefixes)
    parser.feed(data.decode("utf-8", errors="replace"))
    results = [{"key": hashlib.sha256(f"{source}:{link}".encode()).hexdigest(),
                "title": title, "link": link}
               for link, title in parser.articles.items()]
    if not results:
        raise ValueError("No readable editorial links")
    return results


def read_source(source, fetcher=fetch):
    if source.get("url"):
        try:
            return parse_feed(fetcher(source["url"]), source["name"], source.get("link_identity", False))
        except Exception:
            if not source.get("news_page"):
                raise
            logging.warning("%s: RSS unavailable; trying public news page", source["name"])
    page = source["news_page"]
    return parse_news_page(fetcher(page), source["name"], page, source["article_prefixes"])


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


def matches(title, keywords, required_topics=None, excluded=None):
    value = title.casefold()
    return ((not keywords or any(word.casefold() in value for word in keywords))
            and (not required_topics or any(word.casefold() in value for word in required_topics))
            and not any(word.casefold() in value for word in (excluded or [])))


def process_feed(source, state, notify, fetcher=fetch):
    name = source["name"]
    entries = read_source(source, fetcher)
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
        if entry["key"] in known:
            continue
        if matches(entry["title"], source.get("keywords", []), source.get("required_topics"), source.get("excluded")):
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
