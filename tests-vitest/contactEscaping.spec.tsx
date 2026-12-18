import ContactForm from "@/pages/bienvenue/[siret]/contact";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";

vi.mock("@/lib/db", () => ({}));
vi.mock("@/lib/rdvsp/server", () => ({}));
vi.mock("@/lib/webinaires/server", () => ({}));

const HTML_PAYLOAD = '<img src="x-injected" onerror="alert(1)"><b>gras</b>';

const COMMUNE = {
  siret: "21010004600015",
  name: "Ambérieu-en-Bugey",
  type: "commune",
  zipcode: "01500",
  insee_dep: "01",
  epci_name: "CC",
  epci_siret: "24010088300012",
  rcpnt: ["1.1", "1.2"],
  operators: [],
};

const SLOT = { value: "2027-01-05 10:00:00 +0100", label: "05/01/2027 à 10h" };

function renderForm() {
  return render(
    <ContactForm
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      commune={COMMUNE as any}
      operatorId={null}
      selectedServices={[]}
      webinaires={[]}
      rendezVousSlots={[SLOT]}
    />,
  );
}

function fillAndSubmit(email: string) {
  const fill = (label: RegExp, value: string) =>
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  fill(/^Nom/, "Martin");
  fill(/^Prénom/, "Alice");
  fill(/^Fonction/, "DGS");
  fill(/^Email/, email);
  fireEvent.click(screen.getByLabelText(SLOT.label));
  fireEvent.click(screen.getByLabelText(/politique de confidentialité/));
  fireEvent.submit(screen.getByRole("button", { name: "Continuer" }).closest("form")!);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("messages from the server and the visitor are shown as text", () => {
  test("an error message with markup is not injected as HTML", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ success: false, message: HTML_PAYLOAD }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );

    const { container } = renderForm();
    fillAndSubmit("alice@commune.fr");

    await waitFor(() => expect(container.querySelector(".fr-alert--error")).not.toBeNull());
    const alert = container.querySelector(".fr-alert--error")!;
    expect(alert.textContent).toContain(HTML_PAYLOAD);
    expect(container.querySelector("img[src='x-injected']")).toBeNull();
    expect(alert.querySelector("b")).toBeNull();
  });

  test("the email typed by the visitor is not injected as HTML in the code screen", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            success: true,
            requiresCode: true,
            bookingToken: "t".repeat(64),
            slotLabel: SLOT.label,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      ),
    );

    const { container } = renderForm();
    const email = '"><img src="x-injected" onerror="alert(1)">@commune.fr';
    fillAndSubmit(email);

    await waitFor(() => expect(screen.getByText(/Un code de confirmation/)).toBeTruthy());
    expect(container.querySelector("img[src='x-injected']")).toBeNull();
    expect(container.textContent).toContain(email);
  });
});
