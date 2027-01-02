"""Fetch just the public, read-only pages for the Hermes browser tasks into an empty directory."""
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
from pathlib import Path
import sys
import urllib.request

root = Path(sys.argv[1])
root.mkdir(parents=True, exist_ok=True)
if any(root.iterdir()):
    raise SystemExit("Supply an empty directory outside the checkout")
pages = [
    "books/",
    "books/catalogue/category/books/travel_2/index.html",
    "books/catalogue/category/books/mystery_3/index.html",
    "books/catalogue/category/books/mystery_3/page-2.html",
    "books/catalogue/category/books/historical-fiction_4/index.html",
    "books/catalogue/category/books/historical-fiction_4/page-2.html",
    "quotes/", "quotes/page/2/", "quotes/js/", "quotes/js-delayed/", "quotes/static/jquery.js",
]


def fetch(page):
    site, path = page.split("/", 1)
    url = f"https://{site}.toscrape.com/{path}"
    with urllib.request.urlopen(url, timeout=30) as response:
        if response.url != url:
            raise ValueError(f"Unexpected redirect from {url}")
        body = response.read(2_000_000)
    if not body or len(body) == 2_000_000:
        raise ValueError(url)
    target = root / (page + "index.html" if page.endswith("/") else page)
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(body)
    return sha256(body).digest()


with ThreadPoolExecutor(3) as pool:
    print("Combined content SHA256", sha256(b"".join(pool.map(fetch, pages))).hexdigest())
