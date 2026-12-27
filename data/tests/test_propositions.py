"""Crawled websites and emails, proposed only when nothing is declared on Service-Public."""

import pytest

from tasks import sync
from tasks.conformance import validate_conformance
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
        },
    )


def org(website="", email="", type="commune", insee_com="01069"):
    return {
        "type": type,
        "insee_com": insee_com,
        "_st_conformite": [str(issue) for issue in validate_conformance(email, website)],
    }


def test_nothing_declared():
    assert propositions_to_declare(org()) == (WEBSITE, EMAIL)
    assert propositions_to_declare(org(insee_com="01070")) == (WEBSITE, None)
    assert propositions_to_declare(org(insee_com="01071")) == (None, None)


@pytest.mark.parametrize(
    "website", [WEBSITE, "https://autre-site.fr", "https://certines.wixsite.com/x", "https://a b"]
)
def test_any_declared_website_removes_the_proposed_one(website):
    assert propositions_to_declare(org(website=website)) == (None, EMAIL)


@pytest.mark.parametrize("email", [EMAIL, "certines@gmail.com", "pas une adresse"])
def test_any_declared_email_removes_the_proposed_one(email):
    assert propositions_to_declare(org(email=email)) == (WEBSITE, None)


def test_only_communes():
    # A département carries the INSEE code of its chef-lieu
    assert propositions_to_declare(org(type="departement")) == (None, None)


def test_propositions_file():
    assert PROPOSITIONS["01009"] == {"website": "https://andertetcondon.fr/", "email": None}
    assert PROPOSITIONS["01046"] == {"website": None, "email": "mairie@biziat.fr"}
    assert all(len(insee) == 5 for insee in PROPOSITIONS)
    assert all(p["website"] or p["email"] for p in PROPOSITIONS.values())
