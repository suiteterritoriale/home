"""Detection of who manages a website (CMS, site builder, host) and a mail domain.

Markers are deliberately strict: structured HTML elements, headers and hostnames, never a
loose text match, so that a page merely mentioning a vendor is not attributed to it.
"""

import re
from html.parser import HTMLParser
from urllib.parse import urlparse

from .hacked import registrable

# --- Websites ---------------------------------------------------------------

# Only the start of the page is parsed, markers live in <head> and in the footer.
MAX_HTML_CHARS = 200_000

PARKING_DESCRIPTION = re.compile(r"^Ce domaine appartient à la mairie de ", re.IGNORECASE)

# Placeholder pages are small, a longer page is a real site that happens to mention a vendor
PARKING_MAX_HTML_CHARS = 30_000
MAX_TEXT_CHARS = 3_000
REGISTRAR_HOSTS = {
    "domainorder.com", "sedo.com", "dan.com", "afternic.com", "hugedomains.com", "nicsell.com",
    "namebright.com",
}  # fmt: skip
SUSPENDED = re.compile(
    r"(site|compte|account|website|hébergement)\s+(web\s+)?(suspendu|suspended)"
    r"|this account has been suspended|accéder est suspendu"
)
DEFAULT_PAGE_TITLES = (
    "apache2 debian default page", "apache2 ubuntu default page", "apache2 default page",
    "test page for the apache", "welcome to nginx", "welcome to openresty", "iis windows server",
)  # fmt: skip
UNKNOWN_SITE = re.compile(
    r"site inexistant|ce site n.a pas été trouvé sur nos serveurs"
    r"|configuration du load balancer et celle du dns"
)


class _PageSignals(HTMLParser):
    """Collects what the markers need: generator tags, asset URLs and anchors."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.meta = {}  # lowercased meta name -> content
        self.urls = []  # src/href of every element
        self.anchors = []  # (class attribute, href) of every <a>
        self.classes = []  # class attribute of every element
        self.scripts = []  # inline script and style contents
        self.title = ""
        self.text = ""  # start of the visible text, enough to recognise a placeholder page
        self._in_script = False
        self._in_title = False

    def handle_endtag(self, tag):
        if tag in ("script", "style"):
            self._in_script = False
        if tag == "title":
            self._in_title = False

    def handle_data(self, data):
        if self._in_script:
            self.scripts.append(data)
        elif self._in_title:
            self.title += data
        elif len(self.text) < MAX_TEXT_CHARS:
            self.text += data + " "

    def handle_starttag(self, tag, attrs):
        a = {k.lower(): (v or "") for k, v in attrs}
        self._in_script = tag in ("script", "style")
        self._in_title = tag == "title"
        if tag == "meta" and a.get("name") and "content" in a:
            self.meta.setdefault(a["name"].lower(), a["content"])
        if tag == "meta" and a.get("property") in ("og:image", "og:url", "twitter:image"):
            self.urls.append(a.get("content", ""))
        for key in ("src", "href"):
            if a.get(key):
                self.urls.append(a[key])
        if a.get("class"):
            self.classes.append(a["class"])
        if tag == "a":
            self.anchors.append((a.get("class", ""), a.get("href", "")))


def _parse(html):
    page = _PageSignals()
    try:
        page.feed((html or "")[:MAX_HTML_CHARS])
        page.close()
    except Exception:  # noqa: S110
        pass  # keep whatever was collected before the parser gave up
    return page


# URL candidates in inline scripts: absolute ones, and paths
_SCRIPT_URL = re.compile(r"""(?:https?:)?//[^\s"'\\<>()]+|/[^\s"'\\<>()]*""")


def _script_urls(scripts):
    """URLs found in inline scripts, with JSON-escaped slashes ("https:\\/\\/a.fr\\/x") undone.
    Paths are kept only when they point into a CMS folder."""
    return [
        url
        for script in scripts
        for url in _SCRIPT_URL.findall(script.replace("\\/", "/"))
        if not url.startswith("/")
        or url.startswith("//")
        or re.search(r"wp-(content|includes)/", url)
    ]


def _any(pattern, values):
    return any(re.search(pattern, v, re.IGNORECASE) for v in values)


def _own_urls(urls, host):
    """The URLs that belong to the site: relative ones and those on its own domain. A page
    that links to a file of another site's CMS (an EPCI's PDF) says nothing about its own."""
    if host is None:
        return urls
    own = registrable(host)

    def is_own(url):
        if re.match(r"^([a-z][a-z0-9+.-]*:)?//", url, re.IGNORECASE):
            try:
                host = urlparse(url if "://" in url else "https:" + url).hostname
            except ValueError:  # malformed URL, e.g. an unrendered shortcode in an href
                return False
            return registrable(host) == own
        # mailto:, javascript:, data: ... are not pages of the site, anything else is relative
        return not re.match(r"^[a-z][a-z0-9+.-]*:", url, re.IGNORECASE)

    return [u for u in urls if is_own(u)]


def _registrable_hosts(urls):
    hosts = set()
    for url in urls:
        try:
            hostname = urlparse(url if "://" in url else "https:" + url).hostname
        except ValueError:
            continue
        if hostname and re.match(r"^([a-z][a-z0-9+.-]*:)?//", url, re.IGNORECASE):
            hosts.add(registrable(hostname))
    return hosts


def _parking(page):
    """Slug of the registrar, host or server placeholder that a small page is, or None."""
    title = " ".join(page.title.lower().split())
    text = " ".join(page.text.lower().split())
    hosts = _registrable_hosts(page.urls)

    if (title == "site en construction" or text.startswith("site en construction")) and (
        "ovhcloud" in text or hosts & {"ovh.com", "ovhcloud.com"}
    ):
        return "parking-ovh"
    if "has been registered with gandi" in text:
        return "parking-gandi"
    if ("lws" in text.split() or "lws.fr" in hosts) and re.search(
        r"arrive bientôt|en cours d.installation|coming soon", title
    ):
        return "parking-lws"
    if (
        hosts & REGISTRAR_HOSTS
        or "namebright" in title
        or re.search(r"domain is for sale|domaine (est )?à vendre|highest bidder", text)
    ):
        return "parking-registrar"
    if SUSPENDED.search(title + " " + text[:400]):
        return "parking-suspended"
    if (
        title.startswith(DEFAULT_PAGE_TITLES)
        or title == "index of /"
        or (title in ("it works!", "it works") and len(text) < 300)
        or UNKNOWN_SITE.search(title + " " + text[:300])
    ):
        return "parking-default"
    return None


def detect_website(headers, html, host=None):
    """Provider slug (or None) from the response headers and the HTML of a page served
    by `host` (the host of the final URL), which restricts the CMS path markers to the
    site's own URLs when given.

    Order matters: platforms built on top of another one come first (Campagnol is a
    WordPress multisite).
    """
    headers = {k.lower(): v for k, v in (headers or {}).items()}
    page = _parse(html)
    generator = page.meta.get("generator", "")
    powered_by = headers.get("x-powered-by", "")
    own_urls = _own_urls(page.urls, host)
    own_script_urls = _own_urls(_script_urls(page.scripts), host)

    if PARKING_DESCRIPTION.match(page.meta.get("description", "")) and "noindex" in page.meta.get(
        "robots", ""
    ):
        return "parking-anct"
    if len(html or "") < PARKING_MAX_HTML_CHARS:
        placeholder = _parking(page)
        if placeholder:
            return placeholder
    # Campagnol: footer link to campagnol.fr carrying the AMRF class, or assets served by
    # the platform's own multisite hosts.
    if any(
        "espaceamrf" in cls.lower().split() and re.match(r"https?://(www\.)?campagnol\.fr", href)
        for cls, href in page.anchors
    ) or _any(r"^https?://[^/]+\.campagnol\.fr/wp-content/", page.urls):
        return "campagnol"
    # Réseau des communes (Communes en réseau): shared static host and "rdcclients" footer link
    if _any(r"^(https?:)?//static\.reseaudescommunes\.fr/", page.urls) or _any(
        r"reseaudescommunes\.fr/\?utm_source=rdcclients", page.urls
    ):
        return "reseau-des-communes"
    # Arnia: the web-suivis analytics host is only used by the sites it hosts
    if _any(r"^(https?:)?//web-suivis\.arnia-bfc\.fr/", page.urls) or _any(
        r"//web-suivis\.arnia-bfc\.fr/", page.scripts
    ):
        return "arnia"
    if generator.lower().startswith("websee") or any(
        re.search(r"(^|\s)websee-(megamenu|barre-flottante)", c) for c in page.classes
    ):
        return "websee"
    if "laetis" in powered_by.lower():
        return "laetis"
    # Intramuros: the site is served by the platform's own app, or hosted on its domain. The
    # news widget (widget.intramuros.org) embedded in another CMS does not make it the platform.
    if (
        (host is not None and registrable(host) == "intramuros.org")
        or _any(r"cloudfront\.net/intramuros-web/production/", page.urls)
        or any("com.intramuros.intramuros" in v for v in page.meta.values())
    ):
        return "intramuros"

    if (
        generator.lower().startswith("wordpress")
        or "https://api.w.org/" in headers.get("link", "")
        or _any(r"(^|/)wp-(content|includes)/", own_urls)
        or _any(r"(^|/)wp-(content/(plugins|themes)|includes)(/|$)", own_script_urls)
    ):
        return "wordpress"
    if generator.lower().startswith("joomla") or _any(
        r"/media/(jui|system)/js/|/media/jui/", own_urls
    ):
        return "joomla"
    if (
        generator.lower().startswith("drupal")
        or "drupal" in headers.get("x-generator", "").lower()
        or "x-drupal-cache" in headers
    ):
        return "drupal"
    if generator.lower().startswith("typo3") or _any(r"/typo3(temp|conf)/", own_urls):
        return "typo3"
    if (
        generator.lower().startswith("wix.com")
        or "x-wix-request-id" in headers
        or _any(r"^https://static\.wixstatic\.com/", page.urls)
    ):
        return "wix"
    if generator.lower().startswith("jimdo"):
        return "jimdo"
    if generator.lower().startswith("e-monsite"):
        return "e-monsite"
    if re.match(r"(ez publish|ibexa)", generator, re.IGNORECASE) or re.match(
        r"(ez publish|ibexa)", powered_by, re.IGNORECASE
    ):
        return "ibexa"
    if generator.lower().startswith("spip") or headers.get("composed-by", "").startswith("SPIP"):
        return "spip"
    if generator.lower().startswith("websico"):
        return "websico"
    if generator.lower().startswith("ionos mywebsite") or _any(
        r"^(https?:)?//[^/]*(1and1-editor\.com|website-start\.de|mywebsite-editor\.online)/",
        page.urls,
    ):
        return "ionos-mywebsite"
    if generator.lower().startswith("cms i3c"):
        return "cms-i3c"
    if generator.lower().startswith("illicopage"):
        return "illicopage"
    if generator.lower().startswith("contao"):
        return "contao"
    return None


# Files that carry the version of WordPress core, not of a bundled library like jQuery
_WP_CORE_FILES = re.compile(
    r"wp-includes/(?:js/wp-emoji-release\.min\.js|css/classic-themes(?:\.min)?\.css"
    r"|css/dist/block-library/(?:style|theme)(?:\.min)?\.css|css/dashicons(?:\.min)?\.css"
    r"|js/wp-embed\.min\.js)\?ver=(\d+\.\d+(?:\.\d+)?)"
)


def detect_version(provider, headers, html):
    """Version of the CMS, when the page already tells it, else None. WordPress gives its
    full version, Drupal its major version, SPIP and Ibexa their full version."""
    headers = {k.lower(): v for k, v in (headers or {}).items()}
    html = (html or "")[:MAX_HTML_CHARS]
    generator = _parse(html).meta.get("generator", "")
    found = None
    if provider == "wordpress":
        found = re.match(r"WordPress (\d+\.\d+(?:\.\d+)?)", generator) or _WP_CORE_FILES.search(
            html
        )
    elif provider == "drupal":
        found = re.match(r"Drupal (\d+)", generator) or re.match(
            r"Drupal (\d+)", headers.get("x-generator", "")
        )
    elif provider == "spip":
        found = re.match(r"SPIP (\d+(?:\.\d+)+)", generator) or re.match(
            r"SPIP (\d+(?:\.\d+)+)", headers.get("composed-by", "")
        )
    elif provider == "ibexa":
        found = re.search(
            r"(?:v|\b)(\d+\.\d+(?:\.\d+)?)", headers.get("x-powered-by", "")
        ) or re.search(r"(\d+\.\d+(?:\.\d+)?)", generator)
    return found.group(1) if found else None


# --- Mail -------------------------------------------------------------------

# Mailbox providers, matched on the MX host (the host or any of its parent domains).
MX_PROVIDERS = {
    "outlook": ("outlook.com", "mx.microsoft"),
    "google": ("google.com", "googlemail.com"),
    "ovh": ("ovh.net",),
    "orange": ("orange.fr", "wanadoo.fr"),
    "laposte": ("laposte.net",),
    "free": ("free.fr",),
    "sfr": ("sfr.fr",),
    "ionos": ("ionos.fr", "ionos.com", "ionos.de", "kundenserver.de", "1and1.fr"),
    "o2switch": ("o2switch.net",),
    "gandi": ("gandi.net",),
    "infomaniak": ("infomaniak.ch",),
    "mailo": ("mailo.com",),
    "proton": ("protonmail.ch", "proton.ch"),
    "zoho": ("zoho.eu", "zoho.com"),
    "yahoo": ("yahoodns.net",),
    "icloud": ("icloud.com",),
    "jvs": ("jvsonline.fr",),
    "nordnet": ("nordnet.fr",),
    # Regional public IT cooperatives hosting the mail of their members
    "inforoutes": ("inforoutes.fr",),
    "rvvn": ("rvvn.org",),
    "suite-territoriale": ("mail.suite.anct.gouv.fr",),
}

# Filtering gateways: they receive the mail and relay it to a mailbox provider that the
# MX alone does not reveal.
MX_GATEWAYS = {
    "mailinblack": ("mailinblack.com",),
    "hornetsecurity": ("hornetsecurity.com", "vadesecure.com"),
    "clean-mailbox": ("clean-mailbox.com",),
    "cleanmail": ("cleanmail.eu",),
    "numerian": ("numerian.fr",),
    "security-mail": ("security-mail.net",),
    "mimecast": ("mimecast.com",),
    "xefi": ("xefi.fr",),
    "trendmicro": ("trendmicro.eu",),
    "proofpoint": ("pphosted.com",),
    "emailsecurity": ("emailsecurity.app",),
    "securemail": ("securemail.pro",),
    "forcepoint": ("mailcontrol.com",),
    "altospam": ("altospam.com", "altospam.net"),
    "cisco": ("iphmx.com",),
    "sophos": ("sophos.com",),
    "fortinet": ("fortimailcloud.com",),
    "barracuda": ("barracudanetworks.com",),
    "proofpoint-essentials": ("ppe-hosted.com",),
}

# SPF includes that name the mailbox provider behind a gateway.
SPF_BACKENDS = {
    "outlook": ("spf.protection.outlook.com",),
    "google": ("_spf.google.com",),
    "ovh": ("mx.ovh.com",),
    "mailo": ("mailo.com",),
    "gandi": ("_mailcust.gandi.net",),
    "ionos": ("_spf-eu.ionos.com", "_spf.ionos.com"),
    "infomaniak": ("spf.infomaniak.ch",),
    "zoho": ("zoho.eu", "zoho.com"),
}


def _host_matches(host, domains):
    host = host.lower().rstrip(".")
    return any(host == d or host.endswith("." + d) for d in domains)


def _lookup(host, table):
    return next((slug for slug, domains in table.items() if _host_matches(host, domains)), None)


def detect_mail(mx_hosts, spf_record):
    """Mail provider info from the MX hosts (lowest preference first) and the SPF record.

    Returns a dict that may hold `mx_provider` (mailbox provider seen on the MX),
    `mx_gateway` (filtering gateway seen on the MX) and `mx_backend` (mailbox provider
    named by the SPF includes, only looked up when a gateway is in front).
    """
    result = {}
    for host in mx_hosts:
        provider = _lookup(host, MX_PROVIDERS)
        if provider:
            result["mx_provider"] = provider
            break
        gateway = _lookup(host, MX_GATEWAYS)
        if gateway:
            result["mx_gateway"] = gateway
            includes = re.findall(r"\binclude:(\S+)", spf_record or "", re.IGNORECASE)
            for include in includes:
                backend = _lookup(include, SPF_BACKENDS)
                if backend:
                    result["mx_backend"] = backend
                    break
            break
    return result
