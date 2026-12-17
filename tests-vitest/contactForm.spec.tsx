import ContactForm from "@/pages/bienvenue/[siret]/contact";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";

vi.mock("@/lib/db", () => ({}));
vi.mock("@/lib/rdvsp/server", () => ({}));
vi.mock("@/lib/webinaires/server", () => ({}));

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
const SERVICES = [
  { id: 1, name: "Messages", description: "Messagerie" },
  { id: 2, name: "Agenda", description: "Calendrier" },
];

type Props = Parameters<typeof ContactForm>[0];

function form(props: Partial<Props> = {}) {
  return (
    <ContactForm
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      commune={COMMUNE as any}
      operatorId={null}
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      selectedServices={SERVICES as any}
      webinaires={[]}
      rendezVousSlots={[SLOT]}
      {...props}
    />
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("when the slots disappear after a refresh", () => {
  test("keeps the précisions and the services the visitor unchecked", () => {
    const { rerender } = render(form());
    fireEvent.change(screen.getByRole("textbox", { name: "" }), {
      target: { value: "Plutôt le matin" },
    });
    fireEvent.click(screen.getByLabelText(/Agenda/));
    expect((screen.getByLabelText(/Agenda/) as HTMLInputElement).checked).toBe(false);
    expect((screen.getByLabelText(/Messages/) as HTMLInputElement).checked).toBe(true);

    // The refresh brings a page without slots: the section is a different one.
    rerender(form({ rendezVousSlots: [] }));

    expect(screen.queryByText("Rendez-vous individuel")).toBeNull();
    expect((document.querySelector("textarea") as HTMLTextAreaElement).value).toBe(
      "Plutôt le matin",
    );
    expect((screen.getByLabelText(/Agenda/) as HTMLInputElement).checked).toBe(false);
    expect((screen.getByLabelText(/Messages/) as HTMLInputElement).checked).toBe(true);
  });

  test("sends the précisions and only the services still checked", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ success: true }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    render(form());

    const fill = (label: RegExp, value: string) =>
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    fill(/^Nom/, "Martin");
    fill(/^Prénom/, "Alice");
    fill(/^Fonction/, "DGS");
    fill(/^Email/, "alice@commune.fr");
    fireEvent.change(document.querySelector("textarea")!, { target: { value: "Le matin" } });
    fireEvent.click(screen.getByLabelText(/Agenda/));
    fireEvent.click(screen.getByLabelText(SLOT.label));
    fireEvent.click(screen.getByLabelText(/politique de confidentialité/));
    fireEvent.submit(screen.getByRole("button", { name: "Continuer" }).closest("form")!);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent.precisions).toBe("Le matin");
    expect(sent.services).toBe("1");
  });
});

describe("after a webinaire signup", () => {
  const WEBINAIRE = { value: "web-1", label: "12/01/2027 à 10h" };
  const submit = async (response: object) => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify(response), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );
    render(form({ rendezVousSlots: [], webinaires: [WEBINAIRE], selectedServices: [] }));
    const fill = (label: RegExp, value: string) =>
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    fill(/^Nom/, "Martin");
    fill(/^Prénom/, "Alice");
    fill(/^Fonction/, "DGS");
    fill(/^Email/, "alice@commune.fr");
    fireEvent.click(screen.getByLabelText(WEBINAIRE.label));
    fireEvent.click(screen.getByLabelText(/politique de confidentialité/));
    fireEvent.submit(screen.getByRole("button", { name: "Continuer" }).closest("form")!);
  };

  test("says the invitation for that date was emailed, and keeps the contact line", async () => {
    await submit({ success: true, webinaireLabel: WEBINAIRE.label });

    await screen.findByText(/Vous êtes inscrit au webinaire du 12\/01\/2027 à 10h/);
    expect(screen.getByText(/invitation/).textContent).toContain("alice@commune.fr");
    expect(screen.getByText("contact@suite.anct.gouv.fr")).toBeTruthy();
  });

  test("shows the generic screen when the visitor was not added", async () => {
    await submit({ success: true });

    await screen.findByText(/Vous serez recontacté/);
    expect(screen.queryByText(/Vous êtes inscrit/)).toBeNull();
  });
});

describe("while a confirmation is running", () => {
  test("the visitor cannot go back to edit the request, so the booking stays the pending one", async () => {
    let finishConfirmation: (response: Response) => void = () => {};
    const json = (body: object, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) =>
        url.includes("/confirm")
          ? new Promise<Response>((resolve) => {
              finishConfirmation = resolve;
            })
          : Promise.resolve(
              json({
                success: true,
                requiresCode: true,
                bookingToken: "t".repeat(64),
                slotLabel: SLOT.label,
              }),
            ),
      ),
    );
    render(form({ selectedServices: [] }));

    const fill = (label: RegExp, value: string) =>
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    fill(/^Nom/, "Martin");
    fill(/^Prénom/, "Alice");
    fill(/^Fonction/, "DGS");
    fill(/^Email/, "alice@commune.fr");
    fireEvent.click(screen.getByLabelText(SLOT.label));
    fireEvent.click(screen.getByLabelText(/politique de confidentialité/));
    fireEvent.submit(screen.getByRole("button", { name: "Continuer" }).closest("form")!);

    const code = await screen.findByLabelText(/Code à 6 chiffres/);
    fireEvent.change(code, { target: { value: "123456" } });
    fireEvent.submit(code.closest("form")!);

    const back = await screen.findByRole("button", { name: "Modifier ma demande" });
    await waitFor(() => expect((back as HTMLButtonElement).disabled).toBe(true));

    finishConfirmation(json({ success: true, slotLabel: SLOT.label }));
    await screen.findByText(/Votre rendez-vous du 05\/01\/2027 à 10h est confirmé/);
  });
});
