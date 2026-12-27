"""Crawled websites and emails, proposed only when better than the declared ones."""

import pytest

from tasks import sync
from tasks.conformance import get_rcpnt_conformance, validate_conformance
from tasks.defs import PROPOSITIONS
from tasks.sync import propositions_to_declare

WEBSITE = "https://certines.fr/"
EMAIL = "mairie@certines.fr"


@pytest.fixture(autouse=True)
def propositions(monkeypatch):
    monkeypatch.setattr(
        sync,
        "PROPOSITIONS",
        {
            "01069": {"website": WEBSITE, "email": EMAIL},
            "01070": {"website": WEBSITE, "email": None},
            "01072": {"website": "https://certines.com/", "email": "certines@wanadoo.fr"},
            "01073": {"website": "https://certines.wixsite.com/x", "email": None},
        },
    )


def org(website="", email="", type="commune", insee_com="01069"):
    return {
        "type": type,
        "insee_com": insee_com,
        "_st_rcpnt": get_rcpnt_conformance(validate_conformance(email, website)),
    }


def test_nothing_declared():
    assert propositions_to_declare(org()) == (WEBSITE, EMAIL)
    assert propositions_to_declare(org(insee_com="01070")) == (WEBSITE, None)
    assert propositions_to_declare(org(insee_com="01071")) == (None, None)


@pytest.mark.parametrize("website", [WEBSITE, "https://autre-site.fr", "http://certines.fr"])
def test_valid_declared_website_removes_the_proposed_one(website):
    assert propositions_to_declare(org(website=website)) == (None, EMAIL)


@pytest.mark.parametrize(
    "website", ["https://certines.com", "https://certines.wixsite.com/x", "https://a b"]
)
def test_invalid_declared_website_keeps_the_proposed_one(website):
    assert propositions_to_declare(org(website=website)) == (WEBSITE, EMAIL)


@pytest.mark.parametrize("email", [EMAIL, "contact@autre-domaine.fr"])
def test_valid_declared_email_removes_the_proposed_one(email):
    assert propositions_to_declare(org(email=email)) == (WEBSITE, None)


@pytest.mark.parametrize("email", ["certines@wanadoo.fr", "certines@gmail.com", "pas une adresse"])
def test_invalid_declared_email_keeps_the_proposed_one(email):
    assert propositions_to_declare(org(email=email)) == (WEBSITE, EMAIL)


def test_proposition_no_better_than_the_declared_one():
    declared = org(website="https://certines.com", email="certines@orange.fr", insee_com="01072")
    assert propositions_to_declare(declared) == (None, None)
    # Still proposed when nothing is declared
    assert propositions_to_declare(org(insee_com="01072")) == (
        "https://certines.com/",
        "certines@wanadoo.fr",
    )


def test_website_on_a_shared_platform_is_never_proposed():
    assert propositions_to_declare(org(insee_com="01073")) == (None, None)


def test_only_communes():
    # A département carries the INSEE code of its chef-lieu
    assert propositions_to_declare(org(type="departement")) == (None, None)


def test_propositions_file():
    assert PROPOSITIONS["01009"] == {"website": "https://andertetcondon.fr/", "email": None}
    assert PROPOSITIONS["01046"] == {"website": None, "email": "mairie@biziat.fr"}
    assert all(len(insee) == 5 for insee in PROPOSITIONS)
    assert all(p["website"] or p["email"] for p in PROPOSITIONS.values())
