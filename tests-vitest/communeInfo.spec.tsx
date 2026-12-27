import CommuneInfo from "@/components/onboarding/CommuneInfo";
import type { Commune } from "@/lib/schema";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";

const SILLAS = {
  type: "commune",
  issues: ["EMAIL_DOMAIN_MISMATCH", "EMAIL_DOMAIN_GENERIC"],
  rcpnt: ["1.1", "1.2", "2.1"],
  website_url: "https://sillas.fr/",
  website_domain: "sillas.fr",
  email_official: "mairiedesillas@wanadoo.fr",
  email_domain: "wanadoo.fr",
  service_public_url: "https://lannuaire.service-public.gouv.fr/sillas",
};

const show = (proposed: Partial<Commune>) =>
  render(<CommuneInfo commune={{ ...SILLAS, ...proposed } as Commune} />);

afterEach(cleanup);

test("shows the detected email", () => {
  show({ email_proposed: "contact@sillas.fr" });
  expect(screen.getByText("contact@sillas.fr")).toBeDefined();
  expect(screen.getAllByText(/recherche automatisée/)).toHaveLength(1);
});

test("shows the detected website as a link", () => {
  show({ website_proposed: "https://trouve.fr/" });
  const link = screen.getByText("https://trouve.fr/");
  expect(link.getAttribute("href")).toBe("https://trouve.fr/");
  expect(screen.getAllByText(/recherche automatisée/)).toHaveLength(1);
});

test("shows nothing when nothing was detected", () => {
  show({});
  expect(screen.queryByText(/recherche automatisée/)).toBeNull();
});
