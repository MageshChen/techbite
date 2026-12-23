# TechBite

TechBite is a static technology-learning site hosted on GitHub Pages. Its Digest keeps the existing hand-curated entries and adds articles from the checked-in `data/news.json` feed.

## Dynamic news feed

The updater collects official RSS/Atom feeds and public release/security APIs across Java, Spring, Python, Angular, React, cloud platforms, DevOps/Kubernetes, AI, and security. It needs no API keys or paid services. GitHub Actions runs it every six hours and can also be started manually.

Run the updater locally with `python scripts/update-news.py`. Validate parser, URL, date, and persistence behavior with `python -m unittest discover -s tests -v`. If every external source fails, the updater leaves the existing feed unchanged.
