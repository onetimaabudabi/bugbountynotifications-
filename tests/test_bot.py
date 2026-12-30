"""Legacy Python monitor has been retired; active tests are cloudflare/worker.test.mjs."""
import unittest
from pathlib import Path

class LegacyDisabledTest(unittest.TestCase):
    def test_no_legacy_sources(self):
        import json
        self.assertEqual(json.loads((Path(__file__).parent.parent / 'feeds.json').read_text()), [])
