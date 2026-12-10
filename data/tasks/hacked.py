"""Detection of compromised websites from the HTML of their homepage.

Two kinds of compromise, see classify():
  defaced   the page was replaced or taken over. Any of: title_spam (spam vocabulary in the
            <title>), cjk (text or title mostly CJK on a page declared in French),
            foreign_language (a declared language, or Indonesian text, that no collectivité
            site uses) or hack_notice (the visible text says the site was hacked).
  injected  the site is still its own, with content added to it. Scored: hidden_spam (3) elements
            hidden by CSS (off-screen, 1px...) holding spam words and a link or off-screen
            positioning, form fields and honeypots ignored; body_spam (2) three or more distinct
            spam words in the visible text; bad_script (2) <script src> on a throw-away TLD,
            other than the site's own and known services; obfuscated (1) obfuscated inline loader,
            too common in legitimate code to count on its own.
A redirect to another domain is not a signal: the target page is the one analysed, so a domain
redirected to a spam site is reported as defaced.
"""

import re
from html.parser import HTMLParser
from urllib.parse import urlparse

import tldextract

# See check_dns: build the extractor from the bundled snapshot (no network, no cache writes),
# warmed at import so that concurrent worker threads only read it.
_tld_extract = tldextract.TLDExtract(suffix_list_urls=(), cache_dir=None)
_tld_extract("example.com")

MAX_HTML_CHARS = 300_000

# Attribute runs exclude "<" so that a start tag never spans the next one: unclosed tags
# repeated in a page would otherwise make every match rescan the rest of it.
TAG_WITH_STYLE = re.compile(r"""<(\w+)\b[^<>]*?style=["']([^"'<>]*)["'][^<>]*>""", re.I)
HIDDEN_STYLE = re.compile(
    r"(?:left|top|right|bottom):-\d{3,}|text-indent:-\d{3,}|display:none|visibility:hidden"
    r"|font-size:(?:0(?:px)?(?:;|$)|1px)|height:[0-2](?:\.\d+)?px|opacity:0(?:;|$)|clip:rect\(0"
)
VOID_TAGS = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"}  # fmt: skip
# How far a hidden element is followed to find its end
MAX_ELEMENT_CHARS = 1500
MAX_HIDDEN_ELEMENTS = 2000  # examined per page: bounds the work on a page made of hidden tags
OFFSCREEN = re.compile(r"(?:left|top|right|bottom|text-indent):-\d{3,}(?:px)?(?![\d%.]|em|vw)")
# Text shrunk to nothing: no legitimate reason to put spam words there
TINY = re.compile(r"height:[0-2](?:\.\d+)?px|font-size:[01]px|font-size:0(?:;|$)")
HREF = re.compile(r"""href=["'](https?://[^"'#]+)""", re.I)
SCRIPT_SRC = re.compile(r"""<script[^<>]+src=["']([^"'<>]+)""", re.I)
SPAM = re.compile(
    r"casino|slots?\b|gacor|gambl|betting|\bbet\b|1xbet|baccarat|poker|roulette|viagra|cialis|"
    r"pharma(?:cy)?\b|replica|watches|\bvape|steroid|jackpot|togel|mahjong|escort|\bxxx|"
    r"porn(?!ic)|payday|bitcoin|crypto\s?casino|kiz yurt|sisal|bookmaker|judi\b|pg\s?soft|"
    r"scommesse|kasyno|apuestas|slotxo|lottery|essay writing|buy cheap|"
    # Indonesian gambling and Vietnamese football streaming spam, seen as page titles
    r"situs\b|link alternatif|agen\s?slot|keluaran|b[oó]ng\s?đ[aá]|tr[uự]c\s?ti[eế]p|slot\d{2}",
    re.I,
)
NOTICE = re.compile(
    r"hacked\s+by|(?:site|serveur|page)[^.]{0,40}(?:piraté|hacké|compromis)|"
    r"a été (?:piraté|hacké|défacé)|\bdefaced\b|\bdéfacé|pirated by|piraté par",
    re.I,
)
LEGIT_LINK_DOMAINS = {
    "facebook.com", "twitter.com", "x.com", "youtube.com", "youtu.be", "instagram.com",
    "linkedin.com", "google.com", "google.fr", "goo.gl", "gouv.fr", "service-public.fr",
    "wikipedia.org", "openstreetmap.org", "apple.com", "microsoft.com", "w3.org",
    "wordpress.org", "wordpress.com", "gstatic.com", "googleapis.com", "cnil.fr",
    "pinterest.com", "tiktok.com", "whatsapp.com", "vimeo.com",
}  # fmt: skip
TRUSTED_SCRIPT_DOMAINS = {
    "googleapis.com", "gstatic.com", "google.com", "googletagmanager.com", "google-analytics.com",
    "jquery.com", "cloudflare.com", "jsdelivr.net", "wp.com", "wordpress.com", "facebook.net",
    "facebook.com", "youtube.com", "bootstrapcdn.com", "unpkg.com", "fontawesome.com",
    "gravatar.com", "w.org", "recaptcha.net", "cookiebot.com", "axeptio.eu", "tarteaucitron.io",
    "twitter.com", "addtoany.com", "sharethis.com", "cookieyes.com", "elementor.com",
    "statcounter.com", "maxcdn.com", "googlecode.com", "cdnjs.com", "leafletjs.com",
    "mapbox.com", "gouv.fr", "hcaptcha.com", "stripe.com", "paypal.com", "addthis.com",
    "tiny.cloud", "zoho.com", "weglot.com", "typekit.net", "onetrust.com", "cookielaw.org",
    "complianz.io", "cdn-cookieyes.com", "mailchimp.com", "list-manage.com", "hotjar.com",
    "clarity.ms", "matomo.cloud", "xiti.com", "at-o.net", "wixstatic.com", "squarespace.com",
    "jimdo.com", "jimcdn.com", "e-monsite.com", "webnode.com", "sfr.fr", "orange.fr",
    "meteofrance.com", "bing.com", "yimg.com", "instagram.com", "pinterest.com", "linkedin.com",
    "tiktok.com", "disqus.com", "flickr.com", "polyfill.io", "bootstrap.com", "fb.com",
    "cdninstagram.com", "fbcdn.net", "gtranslate.net", "mywebsite-editor.online",
}  # fmt: skip
CHEAP_TLDS = (
    ".xyz", ".top", ".shop", ".click", ".icu", ".buzz", ".site", ".online", ".store", ".cyou",
    ".cfd", ".sbs", ".lol", ".rest", ".monster",
)  # fmt: skip
OBFUSCATED_JS = re.compile(
    r"eval\(\s*(?:function\(p,a,c,k|atob\()|String\.fromCharCode\((?:\s*\d+\s*,){12,}|"
    r"document\.write\(\s*unescape\(|\\x[0-9a-f]{2}(?:\\x[0-9a-f]{2}){30,}",
    re.I,
)

# Score of each signal, and the minimum score of each confidence level
SCORES = {
    "hidden_spam": 3,
    "title_spam": 3,
    "cjk": 3,
    "foreign_language": 3,
    "body_spam": 2,
    "bad_script": 2,
    "hack_notice": 3,
    "obfuscated": 1,
}
DEFACED_SIGNALS = ("title_spam", "cjk", "foreign_language", "hack_notice")
INJECTED_SIGNALS = ("hidden_spam", "body_spam", "bad_script", "obfuscated")
LEVEL_HIGH = 3
LEVEL_LIKELY = 2

# Declared page language that no collectivité site uses (regional languages and the languages of
# its neighbours are fine), and Indonesian function words for hijacked pages that declare none.
FOREIGN_LANGS = {
    "id",
    "ms",
    "vi",
    "th",
    "zh",
    "ja",
    "ko",
    "ru",
    "tr",
    "ar",
    "hi",
    "fa",
    "bn",
    "ur",
}
INDONESIAN = re.compile(
    r"\b(?:yang|untuk|dengan|adalah|dalam|anda|kami|terbaru|resmi|situs|daftar|bonus)\b"
)


def registrable(host):
    return _tld_extract(host or "").top_domain_under_public_suffix


def _hostname(url):
    try:
        return urlparse(url).hostname or ""
    except ValueError:
        return ""


class _VisibleText(HTMLParser):
    """Text of the page, without scripts, styles and other non-rendered elements."""

    SKIP = {"script", "style", "noscript", "template", "svg"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts = []
        self.title = ""
        self.lang = ""
        self._skip = 0
        self._in_title = False
        # The head ends with its closing tag or at the start of the body, whichever comes first,
        # so that a page without </head> keeps its text
        self._in_head = False

    def handle_starttag(self, tag, attrs):
        if tag == "html":
            self.lang = dict(attrs).get("lang") or ""
        if tag == "head":
            self._in_head = True
        if tag == "body":
            self._in_head = False
        if tag == "title":
            self._in_title = True
        if tag in self.SKIP:
            self._skip += 1

    def handle_endtag(self, tag):
        if tag == "head":
            self._in_head = False
        if tag == "title":
            self._in_title = False
        if tag in self.SKIP and self._skip:
            self._skip -= 1

    def handle_data(self, data):
        if self._in_title:
            self.title += data
        elif not self._skip and not self._in_head:
            self.parts.append(data)


def _parse(html):
    parser = _VisibleText()
    try:
        parser.feed(html)
        parser.close()
    except Exception:  # noqa: S110
        pass  # keep what was collected before the parser gave up
    text = re.sub(r"\s+", " ", " ".join(parser.parts)).strip()
    title = re.sub(r"\s+", " ", parser.title).strip()
    return text, title, parser.lang


def _element_html(html, start_tag):
    """The HTML of the element opened by the regex match `start_tag`: up to its matching closing
    tag (nested elements of the same name included), just the tag for a void element, and at
    most MAX_ELEMENT_CHARS for an element that is never closed. HTML rules: a trailing slash
    does not close a non-void element, comments and script/style contents are skipped."""
    tag = start_tag.group(1).lower()
    if tag in VOID_TAGS:
        return start_tag.group(0)
    limit = min(len(html), start_tag.end() + MAX_ELEMENT_CHARS)
    depth = 1
    tokens = rf"<!--.*?-->|<(script|style)\b.*?</\1\s*>|<(/?){tag}\b[^>]*>"
    for m in re.finditer(tokens, html[start_tag.end() : limit], re.I | re.S):
        if m.group(2) is None:
            continue
        depth += -1 if m.group(2) else 1
        if depth == 0:
            return html[start_tag.start() : start_tag.end() + m.end()]
    return html[start_tag.start() : limit]


def hidden_spam(html, own):
    """(number of hidden spam elements, external domains linked from them)."""

    count = 0
    examined = 0
    external = {}
    for m in TAG_WITH_STYLE.finditer(html):
        if m.group(1).lower() in ("input", "button", "select", "textarea", "label", "form", "svg"):
            continue
        style = m.group(2).lower().replace(" ", "")
        if not HIDDEN_STYLE.search(style):
            continue
        examined += 1
        if examined > MAX_HIDDEN_ELEMENTS:
            break
        segment = _element_html(html, m)
        domains = {registrable(_hostname(u)) for u in HREF.findall(segment)}
        domains -= {own, ""}
        domains -= LEGIT_LINK_DOMAINS
        if SPAM.search(segment) and (domains or OFFSCREEN.search(style) or TINY.search(style)):
            count += 1
            for d in domains:
                external[d] = external.get(d, 0) + 1
    return count, sorted(external, key=external.get, reverse=True)[:6]


def bad_scripts(html, own, final_own):
    found = []
    for src in SCRIPT_SRC.findall(html):
        if not src.startswith(("http", "//")):
            continue
        host = _hostname(src if src.startswith("http") else "https:" + src)
        domain = registrable(host)
        if domain in (own, final_own) or domain in TRUSTED_SCRIPT_DOMAINS:
            continue
        if host.endswith(CHEAP_TLDS):
            found.append(src[:80])
    return found[:3], [m.group(0)[:40] for m in OBFUSCATED_JS.finditer(html)][:2]


def cjk_ratio(text):
    if not text:
        return 0.0
    return sum(1 for c in text if "぀" <= c <= "ヿ" or "一" <= c <= "鿿") / len(text)


def analyse(host, html, final_url=None):
    """Signals found on the page served for `host` (after redirects, at `final_url`)."""

    html = (html or "")[:MAX_HTML_CHARS]
    own = registrable(host)
    final_own = registrable(_hostname(final_url)) if final_url else own
    text, title, lang = _parse(html)
    hidden, hidden_domains = hidden_spam(html, own)
    scripts, obfuscated = bad_scripts(html, own, final_own)
    words = sorted({w.lower() for w in SPAM.findall(re.sub(r"\S{40,}", " ", text))})
    notice = NOTICE.search(text)
    signals = {
        "hidden_spam": hidden > 0,
        "title_spam": any(w.lower() not in host.lower() for w in SPAM.findall(title)),
        "cjk": (cjk_ratio(text) > 0.15 or cjk_ratio(title) > 0.3)
        and (not lang or lang.lower().startswith("fr")),
        "foreign_language": lang.lower()[:2] in FOREIGN_LANGS
        or len(set(INDONESIAN.findall(text.lower()))) >= 4,
        "body_spam": len(words) >= 3,
        "bad_script": bool(scripts),
        "hack_notice": bool(notice),
        "obfuscated": bool(obfuscated),
    }
    evidence = {
        "title": title[:100],
        "hidden_domains": hidden_domains,
        "spam_words": words[:8],
        "scripts": scripts,
        "notice": notice.group(0) if notice else "",
    }
    return signals, evidence


def score(signals):
    return sum(SCORES[name] for name, on in signals.items() if on)


def classify(signals):
    """(kind, confidence) of the compromise, or None.

    "defaced": the page was replaced or taken over (spam title, CJK takeover, hack notice),
    always reported with high confidence. "injected": the page is still the site's own, with
    spam or a malicious script added to it, "high" or "likely" depending on the evidence.
    """
    if any(signals[name] for name in DEFACED_SIGNALS):
        return "defaced", "high"
    s = sum(SCORES[name] for name in INJECTED_SIGNALS if signals[name])
    if s >= LEVEL_HIGH:
        return "injected", "high"
    if s >= LEVEL_LIKELY:
        return "injected", "likely"
    return None


def explain(signals, evidence):
    """Short human description of the signals found."""
    parts = []
    if signals["hidden_spam"]:
        parts.append(
            "hidden spam links"
            + (f" to {evidence['hidden_domains'][0]}" if evidence["hidden_domains"] else "")
        )
    if signals["title_spam"]:
        parts.append(f"spam title: {evidence['title']}")
    if signals["cjk"]:
        parts.append("page mostly in Chinese or Japanese")
    if signals["foreign_language"]:
        parts.append("page in a language unrelated to the site")
    if signals["body_spam"]:
        parts.append("spam words: " + ", ".join(evidence["spam_words"][:4]))
    if signals["bad_script"]:
        parts.append(f"suspicious script: {evidence['scripts'][0]}")
    if signals["hack_notice"]:
        parts.append(f"hack notice: {evidence['notice']}")
    if signals["obfuscated"]:
        parts.append("obfuscated script")
    return "; ".join(parts)
