import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import bot

def rss(*items):
    return ('<rss><channel>' + ''.join(
        f'<item><guid>{i}</guid><title>{title}</title><link>https://example.org/news/{i}</link></item>'
        for i, title in items) + '</channel></rss>').encode()

class BotTests(unittest.TestCase):
    def test_rss(self):
        self.assertEqual(bot.parse_feed(rss(("1", "News")), "demo")[0]["title"], "News")

    def test_atom(self):
        raw = b'<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>one</id><title>News</title><link href="https://example.org/news"/></entry></feed>'
        self.assertEqual(bot.parse_feed(raw, "demo")[0]["link"], "https://example.org/news")

    def test_first_run_and_dedup(self):
        source = {"name": "Demo", "url": "https://example.org/feed", "keywords": ["launch"]}
        notifications, state = [], {}
        with tempfile.TemporaryDirectory() as directory, patch.object(bot, "STATE", Path(directory) / "state.json"):
            bot.process_feed(source, state, notifications.append, lambda _: rss(("1", "Old launch")))
            self.assertEqual(notifications, [])
            latest = rss(("3", "New launch"), ("2", "Unrelated"), ("1", "Old launch"))
            self.assertEqual(bot.process_feed(source, state, notifications.append, lambda _: latest), 1)
            self.assertEqual(bot.process_feed(source, bot.load_state(), notifications.append, lambda _: latest), 0)
            self.assertEqual(len(notifications), 1)
            self.assertIn("New launch", notifications[0])

    def test_retry_after_failed_send(self):
        source = {"name": "Demo", "url": "https://example.org/feed"}
        state = {}
        with tempfile.TemporaryDirectory() as directory, patch.object(bot, "STATE", Path(directory) / "state.json"):
            bot.process_feed(source, state, lambda _: None, lambda _: rss(("1", "Old")))
            def fail(_): raise RuntimeError("test")
            latest = rss(("2", "New"), ("1", "Old"))
            with self.assertRaises(RuntimeError):
                bot.process_feed(source, state, fail, lambda _: latest)
            self.assertEqual(bot.process_feed(source, bot.load_state(), lambda _: None, lambda _: latest), 1)

    def test_public_news_html(self):
        raw = b'<a href="/news/demo"><h2>Introducing a new bug bounty program</h2> Read More -&gt;</a><a href="/news/demo">Read More</a><a href="https://other.example/news/demo">Unrelated external link</a><a href="/programs/demo">Not an article link</a>'
        entries = bot.parse_news_page(raw, "Demo", "https://example.org/blog/news", ["/news/"])
        self.assertEqual(len(entries), 1)
        self.assertEqual(entries[0]["link"], "https://example.org/news/demo")
        self.assertEqual(entries[0]["title"], "Introducing a new bug bounty program")

    def test_source_fallback(self):
        source = {"name":"Demo", "url":"https://example.org/feed", "news_page":"https://example.org/blog/news", "article_prefixes":["/news/"]}
        def fetcher(url):
            if url.endswith("/feed"):
                raise ValueError("unavailable")
            return b'<a href="/news/demo">Public editorial headline</a>'
        self.assertEqual(bot.read_source(source, fetcher)[0]["title"], "Public editorial headline")

    def test_announcement_filter(self):
        kwargs = dict(keywords=["launch","announc"], required_topics=["bug bounty"], excluded=["roundup"])
        self.assertTrue(bot.matches("Announcing a bug bounty initiative", **kwargs))
        self.assertFalse(bot.matches("Announcing a new software release", **kwargs))
        self.assertFalse(bot.matches("Bug bounty launch roundup", **kwargs))

    def test_bad_xml(self):
        with self.assertRaises(ValueError):
            bot.parse_feed(b'<!DOCTYPE rss><rss/>', "test")

if __name__ == "__main__":
    unittest.main()
