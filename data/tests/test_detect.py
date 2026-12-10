import time

import pytest

from ..tasks.detect import detect_mail, detect_version, detect_website

PARKING = (
    "<!doctype html><html lang=fr><head><title>sully60.fr</title>"
    '<meta name=description content="Ce domaine appartient à la mairie de Sully (60380).">'
    "<meta name=robots content=noindex></head><body></body></html>"
)

CAMPAGNOL = (
    '<html><head><link rel="stylesheet" href="https://campagnolv2-1.campagnol.fr'
    '/wp-content/themes/twentyseventeen-child/style.css"></head><body>'
    '<a class="espaceAmrf" href="https://campagnol.fr/" target="_blank"><img></a></body></html>'
)


@pytest.mark.parametrize(
    "headers,html,expected",
    [
        ({}, PARKING, "parking-anct"),
        # Same description but not noindex: not our page
        ({}, PARKING.replace("<meta name=robots content=noindex>", ""), None),
        # Campagnol is a WordPress multisite, it must win over WordPress
        ({}, CAMPAGNOL, "campagnol"),
        # Campagnol footer anchor alone (class + link) is enough, assets may be local
        (
            {},
            '<a class="espaceAmrf x" href="https://campagnol.fr/offres/"></a>'
            '<link href="/wp-content/themes/a/style.css" rel=stylesheet>',
            "campagnol",
        ),
        # A mere link to campagnol.fr is not enough
        ({}, '<a href="https://campagnol.fr/">Campagnol</a><p>Site made with Campagnol</p>', None),
        ({}, '<a class="espaceAmrf" href="https://example.org/">x</a>', None),
        (
            {},
            '<script src="https://static.reseaudescommunes.fr/library/a.js"></script>',
            "reseau-des-communes",
        ),
        (
            {},
            '<a href="https://reseaudescommunes.fr/?utm_source=rdcclients&utm_medium=footerlink">x</a>',
            "reseau-des-communes",
        ),
        ({}, "<p>Un site conçu par reseaudescommunes.fr</p>", None),
        (
            {},
            "<script>g.src='https://web-suivis.arnia-bfc.fr/piwik.js';</script>",
            "arnia",
        ),
        ({}, '<ul class="websee-megamenu-sub"></ul>', "websee"),
        ({"X-Powered-By": "Laetis"}, "<html></html>", "laetis"),
        ({}, '<meta name="generator" content="WordPress 6.8">', "wordpress"),
        ({}, '<meta content="WordPress 6.8" name="generator">', "wordpress"),
        ({}, '<script src="/wp-includes/js/jquery.js"></script>', "wordpress"),
        (
            {},
            '<meta property="og:image" content="https://a.fr/wp-content/uploads/a.png">',
            "wordpress",
        ),
        ({}, '<script>var u="https://a.fr/wp-content/plugins/x/a.png"</script>', "wordpress"),
        (
            {"Link": '<https://a.fr/wp-json/>; rel="https://api.w.org/"'},
            "<html></html>",
            "wordpress",
        ),
        # WordPress paths quoted in text or in a user-supplied link are not a WordPress site
        ({}, "<p>Les fichiers sont dans wp-content/uploads</p>", None),
        ({}, '<script>var pdf="https://other.fr/wp-content/uploads/a.pdf"</script>', None),
        (
            {},
            '<meta name="generator" content="Joomla! - Open Source Content Management">',
            "joomla",
        ),
        ({"X-Generator": "Drupal 10 (https://www.drupal.org)"}, "<html></html>", "drupal"),
        ({}, '<script src="/typo3temp/assets/a.js"></script>', "typo3"),
        ({"X-Wix-Request-Id": "abc"}, "<html></html>", "wix"),
        ({}, '<meta name="generator" content="Jimdo Creator">', "jimdo"),
        # Frameworks say nothing about who manages the site
        ({}, '<script src="/_next/static/chunks/a.js"></script>', None),
        ({"X-Powered-By": "Next.js"}, '<meta name="generator" content="Gatsby 5.0">', None),
        ({}, "", None),
        ({}, "<html><<<< not really html", None),
        # Intramuros: its own app serves the site, the embedded news widget is not the platform
        (
            {},
            '<script src="https://d1.cloudfront.net/intramuros-web/production/_next/static/a.js"></script>',
            "intramuros",
        ),
        (
            {},
            '<meta name="google-play-app" content="app-id=com.intramuros.intramuros.production">',
            "intramuros",
        ),
        ({}, '<script src="https://widget.intramuros.org/js/1.0.0/actualite.js"></script>', None),
        ({}, '<a href="https://appli-intramuros.fr/">Télécharger l\'application</a>', None),
        # Other CMS recognised by their generator tag or header
        ({}, '<meta name="generator" content="eZ Publish">', "ibexa"),
        ({"X-Powered-By": "Ibexa Open Source v4.6.7"}, "<html></html>", "ibexa"),
        ({}, '<meta name="generator" content="SPIP 4.4.33">', "spip"),
        ({"Composed-By": "SPIP @ www.spip.net"}, "<html></html>", "spip"),
        ({}, '<meta name="generator" content="Websico">', "websico"),
        ({}, '<meta name="generator" content="IONOS MyWebsite">', "ionos-mywebsite"),
        ({}, '<script src="https://cdn.website-start.de/a.js"></script>', "ionos-mywebsite"),
        ({}, '<meta name="generator" content="CMS I3C 5.0">', "cms-i3c"),
        ({}, '<meta name="generator" content="ILLICOPAGE 4.0">', "illicopage"),
        ({}, '<meta name="generator" content="Contao Open Source CMS">', "contao"),
        # Mentioning a vendor in the text is not enough
        ({}, "<p>Ce site n'utilise ni SPIP ni Contao ni WordPress.</p>", None),
        # Registrar, host and server placeholder pages, only recognised on small pages
        (
            {},
            "<title>Site en construction</title><body><h1>Site en construction</h1>"
            '<a href="https://www.ovh.com/fr/">Espace Client</a> &copy; Copyright 1999 OVHcloud',
            "parking-ovh",
        ),
        # A commune's own "under construction" page is not a host placeholder
        (
            {},
            "<title>Site en construction</title><body>Commune d'Exemple, site en construction",
            None,
        ),
        (
            {},
            "<title>mairie-test.fr</title><p>This domain name has been registered with Gandi.net</p>",
            "parking-gandi",
        ),
        (
            {},
            "<title>Notre site web arrive bientôt</title><p>Cliquez sur LWS SiteBuilder</p>",
            "parking-lws",
        ),
        (
            {},
            "<title>Domaine</title><a href='https://sold.domainorder.nl/x'>y</a>"
            "<a href='https://www.domainorder.com/'>z</a>",
            "parking-registrar",
        ),
        (
            {},
            "<title>NameBright - Coming Soon</title><p>mairie-test.fr is coming soon</p>",
            "parking-registrar",
        ),
        (
            {},
            "<title>Site suspendu</title><p>Le serveur de ce site web est suspendu.</p>",
            "parking-suspended",
        ),
        (
            {},
            "<title>Account Suspended</title><p>This Account has been suspended.</p>",
            "parking-suspended",
        ),
        (
            {},
            "<title>Le site web auquel vous essayez d'accéder est suspendu</title><p>Website suspended</p>",
            "parking-suspended",
        ),
        (
            {},
            "<title>Apache2 Debian Default Page: It works</title><h1>It works!</h1>",
            "parking-default",
        ),
        ({}, "<title>Welcome to nginx!</title><h1>Welcome to nginx!</h1>", "parking-default"),
        (
            {},
            "<title>Index of /</title><h1>Index of /</h1><pre>Name Last modified</pre>",
            "parking-default",
        ),
        ({}, "<title>Index of /documents</title><h1>Index of /documents</h1>", None),
        (
            {},
            "<title>Site inexistant</title><p>Ce site n'a pas été trouvé sur nos serveurs</p>",
            "parking-default",
        ),
        # Same texts on a full-size page: a real site that mentions them
        (
            {},
            "<title>Site suspendu</title><p>" + "Compte rendu du conseil. " * 2000 + "</p>",
            None,
        ),
        # A page of a real site that is about a suspended service
        ({}, "<title>Mairie</title><p>La cantine est suspendue pendant les vacances.</p>", None),
    ],
)
def test_detect_website(headers, html, expected):
    assert detect_website(headers, html) == expected


@pytest.mark.parametrize(
    "html,expected",
    [
        # A link to another site's WordPress files says nothing about this one
        ('<a href="https://epci.example.fr/wp-content/uploads/a.pdf">PDF</a>', None),
        ('<img src="https://epci.example.fr/wp-content/uploads/a.png">', None),
        ('<link rel="stylesheet" href="https://epci.example.fr/media/system/js/a.js">', None),
        # Relative URLs, own domain (with or without www) and protocol-relative URLs count
        ('<link rel="stylesheet" href="/wp-content/themes/a/style.css">', "wordpress"),
        ('<link rel="stylesheet" href="wp-content/themes/a/style.css">', "wordpress"),
        ('<script src="https://www.mairie-test.fr/wp-includes/js/a.js"></script>', "wordpress"),
        ('<script src="//cdn.mairie-test.fr/wp-includes/js/a.js"></script>', "wordpress"),
        ('<script src="/media/system/js/core.js"></script>', "joomla"),
        ('<a href="javascript:void(0)//wp-content/">x</a>', None),
        # The same holds for URLs written in inline scripts, with or without a trailing slash
        ('<script>var f="https://www.mairie-test.fr/wp-content/plugins"</script>', "wordpress"),
        ('<script>var f="https://epci.example.fr/wp-content/plugins/x/a.png"</script>', None),
        (
            '<script>var f="https://www.mairie-test.fr/wp-content/plugins/x/a.png"</script>',
            "wordpress",
        ),
        ('<script>var f="/wp-content/plugins/x/a.png"</script>', "wordpress"),
        (
            '<script>var f={"u":"https:\\/\\/mairie-test.fr\\/wp-includes\\/js\\/a.js"}</script>',
            "wordpress",
        ),
        # Plain paths in scripts are not CMS markers
        ('<script>var f="/assets/js/a.js"</script>', None),
        # Malformed URLs must not break the detection
        (
            '<a href="//[contact-form-7 id=4f852f2 title=x]/">a</a>'
            '<link href="/wp-content/themes/a/style.css">',
            "wordpress",
        ),
        # Generator tag and REST header do not depend on URLs
        ('<meta name="generator" content="WordPress 6.8">', "wordpress"),
    ],
)
def test_cms_markers_need_own_urls(html, expected):
    assert detect_website({}, html, host="www.mairie-test.fr") == expected


@pytest.mark.parametrize(
    "mx_hosts,spf,expected",
    [
        (["mairie-fr.mail.protection.outlook.com."], "", {"mx_provider": "outlook"}),
        (["eur.olc.protection.outlook.com"], "", {"mx_provider": "outlook"}),
        (["aspmx.l.google.com", "alt1.aspmx.l.google.com"], "", {"mx_provider": "google"}),
        (["mx1.mail.ovh.net", "mx2.mail.ovh.net"], "", {"mx_provider": "ovh"}),
        (["smtp-in.orange.fr"], "", {"mx_provider": "orange"}),
        (["mx1.mail.suite.anct.gouv.fr"], "", {"mx_provider": "suite-territoriale"}),
        # Lowest preference first: the first known host decides
        (["mx.example.org", "mx1.mail.ovh.net"], "", {"mx_provider": "ovh"}),
        # Parent-domain match on label boundary only
        (["mail.notovh.net"], "", {}),
        (["ovh.net.evil.example"], "", {}),
        ([], "", {}),
        (["mx.mairie-exemple.fr"], "v=spf1 include:spf.protection.outlook.com -all", {}),
        # Gateway: the SPF names the backend
        (
            ["mx-mibc-fr-08.mailinblack.com"],
            "v=spf1 include:spf.mailinblack.com include:spf.protection.outlook.com -all",
            {"mx_gateway": "mailinblack", "mx_backend": "outlook"},
        ),
        (
            ["vade-mx-fr01.hornetsecurity.com"],
            "v=spf1 a mx -all",
            {"mx_gateway": "hornetsecurity"},
        ),
        (
            ["mail.clean-mailbox.com"],
            "v=spf1 include:mailo.com ~all",
            {"mx_gateway": "clean-mailbox", "mx_backend": "mailo"},
        ),
        # SPF of a domain with its own MX is never used to name a provider
        (
            ["smtp-in.orange.fr"],
            "v=spf1 include:spf.protection.outlook.com -all",
            {"mx_provider": "orange"},
        ),
        # Other Microsoft MX hostnames
        (["mairie-test-fr.mx.microsoft"], "", {"mx_provider": "outlook"}),
        (["mairie-test.mail.eo.outlook.com"], "", {"mx_provider": "outlook"}),
        (["mx1.o2switch.net"], "", {"mx_provider": "o2switch"}),
        (["mx00.1and1.fr"], "", {"mx_provider": "ionos"}),
        (
            ["esa1.mairie-test.c1.iphmx.com"],
            "v=spf1 include:spf.protection.outlook.com -all",
            {"mx_gateway": "cisco", "mx_backend": "outlook"},
        ),
        (["mx.sophos.com"], "", {"mx_gateway": "sophos"}),
        (["vsmtp3.inforoutes.fr"], "", {"mx_provider": "inforoutes"}),
        (["mail1.rvvn.org"], "", {"mx_provider": "rvvn"}),
    ],
)
def test_detect_mail(mx_hosts, spf, expected):
    assert detect_mail(mx_hosts, spf) == expected


WP_CORE_CSS = (
    '<link rel="stylesheet" href="/wp-includes/css/dist/block-library/style.min.css?ver=6.8.7">'
)
JQUERY = '<script src="/wp-includes/js/jquery/jquery.min.js?ver=3.7.1"></script>'


@pytest.mark.parametrize(
    "provider,headers,html,expected",
    [
        ("wordpress", {}, '<meta name="generator" content="WordPress 6.8.1">', "6.8.1"),
        ("wordpress", {}, '<meta name="generator" content="WordPress 6.8">', "6.8"),
        # Attribute order does not matter
        ("wordpress", {}, '<meta content="WordPress 6.8.2" name="generator">', "6.8.2"),
        ("spip", {}, '<meta content="SPIP 4.4.33" name="generator" />', "4.4.33"),
        # Generator removed: the version of a core file is used, never the one of a bundled library
        ("wordpress", {}, WP_CORE_CSS, "6.8.7"),
        ("wordpress", {}, JQUERY, None),
        ("wordpress", {}, "<html></html>", None),
        (
            "drupal",
            {},
            '<meta name="generator" content="Drupal 10 (https://www.drupal.org)">',
            "10",
        ),
        ("drupal", {"X-Generator": "Drupal 11 (https://www.drupal.org)"}, "", "11"),
        ("spip", {}, '<meta name="generator" content="SPIP 4.4.33">', "4.4.33"),
        ("spip", {"Composed-By": "SPIP 3.1.15 @ www.spip.net + spip(3.1.15)"}, "", "3.1.15"),
        ("spip", {"Composed-By": "SPIP @ www.spip.net"}, "", None),
        ("ibexa", {"X-Powered-By": "Ibexa Open Source v4.6.7"}, "", "4.6.7"),
        ("ibexa", {"X-Powered-By": "eZ Publish"}, "", None),
        ("joomla", {}, '<meta name="generator" content="Joomla! - Open Source">', None),
    ],
)
def test_detect_version(provider, headers, html, expected):
    assert detect_version(provider, headers, html) == expected


def test_script_with_many_slashes_is_scanned_in_linear_time():
    start = time.monotonic()
    assert detect_website({}, "<script>var f='" + "/a" * 100_000 + "'</script>", "x.fr") is None
    assert time.monotonic() - start < 2
