#!/usr/bin/env python3
"""Local server for the city: like `python3 -m http.server`, but tells the browser to revalidate every file
(Cache-Control: no-cache), so a reload always picks up edited code instead of a heuristically cached copy.

usage: python3 tools/serve.py [port]     (default 8765, serves this repository's root)
"""
import functools
import http.server
import os
import sys


class NoCacheHandler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()


def main():
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8765
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    handler = functools.partial(NoCacheHandler, directory=root)
    with http.server.ThreadingHTTPServer(("127.0.0.1", port), handler) as httpd:
        print(f"Serving {root} at http://127.0.0.1:{port}/ (no-cache)")
        httpd.serve_forever()


if __name__ == "__main__":
    main()
