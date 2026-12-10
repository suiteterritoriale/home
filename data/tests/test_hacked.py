import time

import pytest

from ..tasks.hacked import analyse, classify, score

HOST = "www.mairie-exemple.fr"
FINAL = "https://www.mairie-exemple.fr/"

DEFACED = ("defaced", "high")
INJECTED = ("injected", "high")
INJECTED_LIKELY = ("injected", "likely")


def page(body="", head="", lang="fr"):
    return (
        f'<html lang="{lang}"><head><title>Mairie</title>{head}</head><body>{body}</body></html>'
    )


HIDDEN_LINKS = page(
    '<p>Bienvenue</p><div style="position:absolute;left:-9999px"><a href="https://bad-site.xyz/">'
    "online casino slots</a></div>"
)


def run(html, host=HOST, final=FINAL):
    """(signals found, classification, evidence)"""
    signals, evidence = analyse(host, html, final)
    return {k for k, v in signals.items() if v}, classify(signals), evidence


def test_hidden_spam_links_are_injected():
    found, kind, evidence = run(HIDDEN_LINKS)
    assert found == {"hidden_spam"}
    assert kind == INJECTED
    assert evidence["hidden_domains"] == ["bad-site.xyz"]


def test_hidden_spam_without_link_needs_offscreen():
    # display:none block with spam words but no external link: not enough
    html = page('<div style="display:none">casino slots</div>')
    assert run(html)[0] == set()
    # off-screen positioning is the injection technique
    html = page('<div style="position:absolute;left:-9999px">casino slots</div>')
    assert run(html)[0] == {"hidden_spam"}


def test_hidden_spam_ignores_own_and_legit_links_and_forms():
    html = page(
        '<div style="display:none"><a href="https://www.mairie-exemple.fr/casino">casino</a>'
        '<a href="https://www.facebook.com/x">poker</a></div>'
        '<input style="display:none" value="casino slots" name="honeypot">'
    )
    assert run(html)[0] == set()


def test_spam_title_is_defaced_and_not_triggered_by_own_domain():
    html = (
        '<html lang="fr"><head><title>Slot Gacor Online Casino</title></head><body></body></html>'
    )
    found, kind, _ = run(html)
    assert found == {"title_spam"}
    assert kind == DEFACED
    # The word is part of the host name: not a spam signal
    html = "<html><head><title>Casino de la ville</title></head></html>"
    assert run(html, host="www.casino-ville.fr")[0] == set()


def test_cjk_on_french_page_is_defaced():
    cjk = "日本語のテキストです。" * 30
    found, kind, _ = run(page(f"<p>{cjk}</p>"))
    assert found == {"cjk"}
    assert kind == DEFACED
    # Declared as Japanese: caught by the language signal instead
    assert run(page(f"<p>{cjk}</p>", lang="ja"))[0] == {"foreign_language"}


def test_body_spam_needs_three_distinct_words():
    two = page("<p>Tournoi de poker et soirée casino</p>")
    assert run(two)[0] == set()
    three = page("<p>poker casino roulette</p>")
    found, kind, _ = run(three)
    assert found == {"body_spam"}
    assert kind == INJECTED_LIKELY


def test_hack_notice_is_defaced():
    html = page("<h1>Hacked by Somebody</h1>")
    found, kind, _ = run(html)
    assert found == {"hack_notice"}
    assert kind == DEFACED
    html = page("<p>Notre site a été piraté, nous le remettons en ligne.</p>")
    assert run(html)[0] == {"hack_notice"}


def test_defaced_wins_over_injected():
    html = (
        '<html lang="fr"><head><title>Casino en ligne</title></head><body>'
        '<div style="position:absolute;left:-9999px"><a href="https://bad-site.xyz/">'
        "slots</a></div></body></html>"
    )
    found, kind, _ = run(html)
    assert found == {"title_spam", "hidden_spam"}
    assert kind == DEFACED


def test_script_on_throwaway_tld():
    html = page(head='<script src="https://cdn.evil-loader.xyz/a.js"></script>')
    found, kind, _ = run(html)
    assert found == {"bad_script"}
    assert kind == INJECTED_LIKELY
    # own domain, trusted service and normal TLD are fine
    html = page(
        head='<script src="https://cdn.mairie-exemple.fr/a.js"></script>'
        '<script src="https://www.googletagmanager.com/gtm.js"></script>'
        '<script src="https://cdn.example-agency.com/a.js"></script>'
    )
    assert run(html)[0] == set()


def test_site_builder_editor_script_is_not_suspicious():
    html = page(
        head='<script src="https://1401.sb.mywebsite-editor.online/app/logstate-js.php"></script>'
    )
    assert run(html)[0] == set()


def test_tiny_hidden_text_with_spam_words_is_hidden_spam():
    html = page(
        '<div style="overflow: hidden;height:0.83px;"><h1>Online casino entertainment</h1></div>'
    )
    assert run(html)[0] == {"hidden_spam"}
    # Same markup without spam words is only a layout trick
    html = page('<div style="overflow: hidden;height:0.83px;"><h1>Horaires</h1></div>')
    assert run(html)[0] == set()


@pytest.mark.parametrize(
    "title",
    [
        "VeboTV Trực Tiếp Bóng Đá HD",
        "KIJANGWIN # Agen Slot Online",
        "Situs Togel Hari ini : Data Keluaran HK",
    ],
)
def test_foreign_spam_titles(title):
    html = f'<html lang="fr"><head><title>{title}</title></head><body></body></html>'
    found, kind, _ = run(html)
    assert found == {"title_spam"}
    assert kind == DEFACED


@pytest.mark.parametrize("lang", ["id", "id-ID", "vi", "ja", "zh-CN", "ru"])
def test_page_in_an_unrelated_language_is_defaced(lang):
    found, kind, _ = run(page("<p>Selamat datang</p>", lang=lang))
    assert found == {"foreign_language"}
    assert kind == DEFACED


@pytest.mark.parametrize("lang", ["fr", "en", "de", "nl-NL", "br", "oc", "co", "it", "es", "eu"])
def test_languages_of_a_collectivite_site_are_fine(lang):
    assert run(page("<p>Bienvenue</p>", lang=lang))[0] == set()


def test_indonesian_text_without_declared_language():
    text = "Situs resmi terbaru untuk anda dengan bonus"
    found, kind, _ = run(page(f"<p>{text}</p>"))
    assert found == {"foreign_language"}
    assert kind == DEFACED
    # A few of the words are not enough
    assert run(page("<p>Bonus de rentrée pour les anciens</p>"))[0] == set()


def test_cjk_title_on_a_french_page():
    html = '<html lang="fr"><head><title>ベッドの購入は通販が便利です</title></head><body><p>Mairie</p></body></html>'
    found, kind, _ = run(html)
    assert found == {"cjk"}
    assert kind == DEFACED


def test_one_pixel_text_with_spam_words_is_hidden_spam():
    html = page('<div style="font-size:1px"><h1>Online casino slots</h1></div>')
    assert run(html)[0] == {"hidden_spam"}


def test_hidden_element_ends_with_its_own_closing_tag():
    # A hidden void element holds nothing: the visible content after it is not its content
    html = page(
        '<img style="height:1px" src="/pixel.gif"><p>Tournoi de poker, soirée casino</p>'
        '<a href="https://other.example/">le club</a>'
    )
    assert run(html)[0] == set()
    # The hidden element can be the link itself
    html = page('<a style="display:none" href="https://bad-site.xyz/">casino</a>')
    assert run(html)[0] == {"hidden_spam"}
    # Nested elements of the same name do not end the hidden one early
    html = page(
        '<div style="position:absolute;left:-9999px"><div>Menu</div>'
        '<a href="https://bad-site.xyz/">casino</a></div>'
    )
    assert run(html)[0] == {"hidden_spam"}
    # Spam after the end of a hidden element is the page's own, not hidden
    html = page(
        '<div style="display:none">Menu</div><div><a href="https://bad-site.xyz/">casino</a></div>'
    )
    assert run(html)[0] == set()


def test_hidden_element_boundary_follows_html_rules():
    # A closing tag inside a comment or a script does not end the hidden element
    for raw in (
        "<!-- </div> -->",
        "<script>var s='</div>'</script>",
        "<style>/* </div> */</style>",
    ):
        html = page(
            f'<div style="display:none">{raw}<a href="https://bad-site.xyz/">casino</a></div>'
        )
        assert run(html)[0] == {"hidden_spam"}, raw
        # Content after the hidden element is not part of it
        html = page(
            f'<div style="display:none">{raw}Menu</div><p><a href="https://bad-site.xyz/">casino</a></p>'
        )
        assert run(html)[0] == set(), raw
    # A trailing slash does not close a non-void element
    html = page('<div style="display:none" /><a href="https://bad-site.xyz/">casino</a></div>')
    assert run(html)[0] == {"hidden_spam"}


def test_page_without_closing_head_keeps_its_text():
    html = (
        '<html lang="fr"><head><title>Mairie</title>'
        "<body><p>poker casino roulette</p></body></html>"
    )
    assert run(html)[0] == {"body_spam"}


def test_obfuscated_script_alone_is_ignored():
    html = page(body="<script>eval(atob('ZG9jdW1lbnQ='))</script>")
    found, kind, _ = run(html)
    assert found == {"obfuscated"}
    assert kind is None


def test_clean_pages():
    assert (
        run(page("<p>Horaires de la mairie, pharmacie de garde, école, bibliothèque.</p>"))[0]
        == set()
    )
    assert run("")[0] == set()
    assert run("<html><<<< broken")[0] == set()


def test_injected_signals_add_up():
    signals, _ = analyse(
        HOST, page("<p>poker casino roulette</p><script>eval(atob('x'))</script>"), FINAL
    )
    assert score(signals) == 3
    assert classify(signals) == INJECTED


@pytest.mark.parametrize(
    "unit",
    ["<a ", "<a style='", "<script ", '<script src="', "<!--", '<div style="display:none">'],
)
def test_hostile_markup_is_analysed_in_linear_time(unit):
    # Repeated unclosed constructs must not make the regexes rescan the page at each repeat
    start = time.monotonic()
    analyse(HOST, unit * (150_000 // len(unit)), FINAL)
    assert time.monotonic() - start < 2
