import CustomAlert from "@/components/CustomAlert";
import { findAllServices, findOrganizationsWithOperators } from "@/lib/db";
import {
  groupRendezVousSlotsByDay,
  hasRendezVousCriteria,
  NO_SLOT_VALUE,
  type RendezVousSlot,
} from "@/lib/rdvsp";
import { getRendezVousSlots } from "@/lib/rdvsp/server";
import type { Commune, Service } from "@/lib/schema";
import type { WebinaireSlot } from "@/lib/webinaires";
import { getUpcomingWebinaireSlots } from "@/lib/webinaires/server";
import { fr } from "@codegouvfr/react-dsfr";
import { Alert } from "@codegouvfr/react-dsfr/Alert";
import { Breadcrumb } from "@codegouvfr/react-dsfr/Breadcrumb";
import { Button } from "@codegouvfr/react-dsfr/Button";
import { Checkbox } from "@codegouvfr/react-dsfr/Checkbox";
import { Input } from "@codegouvfr/react-dsfr/Input";
import { RadioButtons } from "@codegouvfr/react-dsfr/RadioButtons";
import { GetServerSideProps } from "next";
import { NextSeo } from "next-seo";
import Link from "next/link";
import { useRouter } from "next/router";
import { FormEvent, useState } from "react";

interface PageProps {
  commune: Commune;
  operatorId: string | null;
  selectedServices: Service[];
  webinaires: WebinaireSlot[];
  rendezVousSlots: RendezVousSlot[];
}

export default function ContactForm(props: PageProps) {
  const { commune, operatorId, selectedServices, webinaires = [], rendezVousSlots = [] } = props;

  const perimetreOperators = (commune.operators || []).filter((op) => op.isPerimetre);
  // Without an OPSN, the ANCT accompanies the collectivité: offer a rendez-vous
  // or webinaire slot instead of a structure de mutualisation to contact.
  // When there is nothing to offer, the regular "Votre demande" block is shown.
  const showRendezVousIndividuel =
    perimetreOperators.length === 0 &&
    hasRendezVousCriteria(commune.rcpnt, commune.email_official) &&
    rendezVousSlots.length > 0;
  const showRendezVous =
    showRendezVousIndividuel || (perimetreOperators.length === 0 && webinaires.length > 0);
  const rendezVousDays = groupRendezVousSlotsByDay(rendezVousSlots);

  const router = useRouter();
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isConfirming, setIsConfirming] = useState(false);
  const [submitStatus, setSubmitStatus] = useState<{
    success: boolean;
    message: string;
  } | null>(null);
  const [showSuccess, setShowSuccess] = useState(false);
  const [userEmail, setUserEmail] = useState("");
  const [pendingBooking, setPendingBooking] = useState<{
    token: string;
    slotLabel: string;
  } | null>(null);
  const [confirmedSlotLabel, setConfirmedSlotLabel] = useState<string | null>(null);
  const [registeredWebinaireLabel, setRegisteredWebinaireLabel] = useState<string | null>(null);
  const [selectedOperatorId, setSelectedOperatorId] = useState<string | null>(operatorId);
  // Kept in state: when the slots disappear (refresh after a taken slot), the section changes
  // and these fields are rendered again, they must not lose what the visitor entered.
  const [precisions, setPrecisions] = useState("");
  const [uncheckedServices, setUncheckedServices] = useState<number[]>([]);
  const toggleService = (id: number) =>
    setUncheckedServices((prev) =>
      prev.includes(id) ? prev.filter((other) => other !== id) : [...prev, id],
    );

  let currentPageBreadcrumbs = [
    {
      label: "Présentation",
      linkProps: {
        href: "/",
      },
    },
    {
      label: "Présence numérique des collectivités",
      linkProps: {
        href: "/conformite/referentiel",
      },
    },
  ];

  if (commune?.type === "commune") {
    currentPageBreadcrumbs = [
      ...currentPageBreadcrumbs,
      ...[
        {
          label: `${commune.epci_name} · ${commune.insee_dep}`,
          linkProps: {
            href: `/bienvenue/${commune.epci_siret}`,
          },
        },
        {
          label: `${commune.name} · ${commune.zipcode}`,
          linkProps: {
            href: `/bienvenue/${commune.siret}`,
          },
        },
      ],
    ];
  }

  if (commune?.type === "epci") {
    currentPageBreadcrumbs = [
      ...currentPageBreadcrumbs,
      {
        label: `${commune.name} · ${commune.insee_dep}`,
        linkProps: {
          href: `/bienvenue/${commune.siret}`,
        },
      },
    ];
  }

  const currentPageLabel = "Formulaire de contact";

  const scrollToError = () => {
    const errorMessage = document.querySelector(".fr-alert--error .fr-alert__title")?.parentElement
      ?.parentElement;
    if (errorMessage) {
      errorMessage.scrollIntoView({ behavior: "smooth" });
    }
  };

  // Re-runs getServerSideProps without losing the form state.
  const refreshSlots = () => {
    router.replace(router.asPath, undefined, { scroll: false });
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setIsSubmitting(true);
    setSubmitStatus(null);

    const formData = new FormData(event.currentTarget);
    const data: Record<string, string> = {};
    formData.forEach((value, key) => {
      data[key] = value as string;
    });

    data.structureNotSuitable = formData.get("structureNotSuitable") === "true" ? "true" : "false";
    data.siret = commune.siret;

    const selectedServiceIds = formData.getAll("services") as string[];
    data.services = selectedServiceIds.join(",");

    try {
      const response = await fetch("/api/communes/signup", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(data),
      });

      const result = await response.json();

      if (!response.ok) {
        setSubmitStatus({ success: false, message: result.message || "Une erreur est survenue." });
        if (result.refresh) refreshSlots();
        setTimeout(() => {
          scrollToError();
        }, 200);
      } else if (result.requiresCode && result.bookingToken && result.slotLabel) {
        setUserEmail(data.email);
        setPendingBooking({ token: result.bookingToken, slotLabel: result.slotLabel });
        setSubmitStatus(null);
      } else {
        setSubmitStatus({ success: true, message: result.message || "Inscription réussie !" });
        setRegisteredWebinaireLabel(result.webinaireLabel || null);
        setShowSuccess(true);
        setUserEmail(data.email);
      }
    } catch (error) {
      console.error("Fetch Error:", error);
      setSubmitStatus({ success: false, message: "Impossible de contacter le serveur." });
      setTimeout(() => {
        scrollToError();
      }, 200);
    }

    setIsSubmitting(false);
  };

  const handleConfirmCode = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!pendingBooking) return;

    const formData = new FormData(event.currentTarget);
    const code = String(formData.get("code") || "").trim();
    if (!/^\d{6}$/.test(code)) {
      setSubmitStatus({
        success: false,
        message: "Veuillez saisir le code à 6 chiffres reçu par email.",
      });
      setTimeout(() => {
        scrollToError();
      }, 200);
      return;
    }

    setIsConfirming(true);
    setSubmitStatus(null);

    try {
      const response = await fetch("/api/communes/rendezvous/confirm", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ token: pendingBooking.token, code }),
      });

      const result = await response.json();
      if (!response.ok) {
        setSubmitStatus({ success: false, message: result.message || "Une erreur est survenue." });
        if (result.refresh) {
          // The slot is gone: back to the form, with fresh slots.
          setPendingBooking(null);
          refreshSlots();
        }
        setTimeout(() => {
          scrollToError();
        }, 200);
      } else if (result.manual) {
        // Not booked: the success screen without a slot says the team will get back to them.
        setPendingBooking(null);
        setShowSuccess(true);
      } else {
        setConfirmedSlotLabel(result.slotLabel || pendingBooking.slotLabel);
        setPendingBooking(null);
        setShowSuccess(true);
      }
    } catch (error) {
      console.error("Fetch Error:", error);
      setSubmitStatus({ success: false, message: "Impossible de contacter le serveur." });
      setTimeout(() => {
        scrollToError();
      }, 200);
    }

    setIsConfirming(false);
  };

  if (showSuccess) {
    return (
      <div
        style={{
          background: "linear-gradient(2deg, #EFEFFF 14.57%, #FCFCFF 83.36%)",
          backgroundRepeat: "no-repeat",
          paddingTop: "1px",
        }}
      >
        <section className={fr.cx("fr-container") + " st-contact-page"}>
          <NextSeo
            title={
              confirmedSlotLabel
                ? "Rendez-vous confirmé"
                : registeredWebinaireLabel
                  ? "Inscription au webinaire confirmée"
                  : "Inscription réussie"
            }
            noindex={true}
          />
          <div>
            <Breadcrumb currentPageLabel={currentPageLabel} segments={currentPageBreadcrumbs} />
          </div>

          <div className="page-wrapper">
            <div className="confirmation-wrapper">
              <Button
                priority="tertiary no outline"
                iconPosition="right"
                iconId="fr-icon-close-line"
                linkProps={{ href: `/bienvenue/${commune.siret}` }}
                style={{ position: "absolute", top: "20px", right: "20px" }}
              >
                Fermer
              </Button>
              <div>
                <div style={{ display: "flex", justifyContent: "center" }}>
                  <img
                    src="/images/plane.svg"
                    alt={confirmedSlotLabel ? "Rendez-vous confirmé" : "Inscription réussie"}
                    width={140}
                    height={140}
                  />
                </div>
                <h3
                  className={fr.cx("fr-h3", "fr-mb-2w")}
                  style={{ textAlign: "center", color: "var(--text-title-blue-france)" }}
                >
                  {confirmedSlotLabel
                    ? "Rendez-vous confirmé"
                    : registeredWebinaireLabel
                      ? "Inscription au webinaire confirmée"
                      : "Demande confirmée"}
                </h3>
                {registeredWebinaireLabel ? (
                  <p className={fr.cx("fr-text--lg", "fr-mb-2w")} style={{ textAlign: "center" }}>
                    Vous êtes inscrit au webinaire du {registeredWebinaireLabel}. Une invitation
                    vous a été envoyée par email à l’adresse {userEmail}. À bientôt !
                  </p>
                ) : confirmedSlotLabel ? (
                  <p className={fr.cx("fr-text--lg", "fr-mb-2w")} style={{ textAlign: "center" }}>
                    Votre rendez-vous du {confirmedSlotLabel} est confirmé. Un email de confirmation
                    vous a été envoyé à l’adresse {userEmail}.
                  </p>
                ) : (
                  <p className={fr.cx("fr-text--lg", "fr-mb-2w")} style={{ textAlign: "center" }}>
                    Vous serez recontacté dans les plus brefs délais à l’adresse {userEmail}
                  </p>
                )}
                <p
                  className={fr.cx("fr-text--xs", "fr-mb-0")}
                  style={{ textAlign: "center", color: "var(--light-text-mention-grey)" }}
                >
                  En cas de problème ou de questions, merci de contacter
                  <br />
                  <Link href="mailto:contact@suite.anct.gouv.fr">contact@suite.anct.gouv.fr</Link>
                </p>
              </div>
            </div>
          </div>
        </section>
      </div>
    );
  }

  // The form below stays mounted (hidden) during the confirmation step, so its
  // values are still there when the user comes back to edit the request.
  const confirmationView = pendingBooking && (
    <div
      style={{
        background: "linear-gradient(2deg, #EFEFFF 14.57%, #FCFCFF 83.36%)",
        backgroundRepeat: "no-repeat",
        paddingTop: "1px",
      }}
    >
      <section className={fr.cx("fr-container") + " st-contact-page"}>
        <NextSeo title="Confirmation du rendez-vous" noindex={true} />
        <div>
          <Breadcrumb currentPageLabel={currentPageLabel} segments={currentPageBreadcrumbs} />
        </div>

        <div className="page-wrapper">
          {submitStatus && !submitStatus.success && (
            <Alert
              className={fr.cx("fr-mb-4w")}
              severity="error"
              title="Erreur lors de la confirmation"
              description={submitStatus.message}
              closable
              onClose={() => setSubmitStatus(null)}
            />
          )}
          <form className="form-wrapper" onSubmit={handleConfirmCode}>
            <div>
              <Button
                type="button"
                priority="tertiary no outline"
                iconPosition="left"
                iconId="fr-icon-arrow-left-line"
                nativeButtonProps={{
                  // While a confirmation is running, the booking it belongs to must stay pending.
                  disabled: isConfirming,
                  onClick: () => {
                    setPendingBooking(null);
                    setSubmitStatus(null);
                  },
                }}
                size="small"
                className="fr-mb-1w"
              >
                Modifier ma demande
              </Button>
              <h3 className={fr.cx("fr-h3", "fr-mb-0")}>Confirmez votre rendez-vous</h3>
            </div>

            <CustomAlert
              className={fr.cx("fr-mb-3w")}
              severity="info"
              title="Un code de confirmation vous a été envoyé"
              description={`Pour confirmer le créneau du ${pendingBooking.slotLabel}, saisissez le code à 6 chiffres envoyé à l’adresse ${userEmail}. L’email vous est envoyé par RDV Service Public.`}
            />

            <div className="form-section">
              <label className="form-section-title">
                <div>
                  <img src="/icons/services.svg" alt="Votre rendez-vous" width={13} />
                </div>
                <h6 className={fr.cx("fr-mb-0")}>Code de confirmation</h6>
              </label>
              <div className="form-section-content">
                <Input
                  label="Code à 6 chiffres *"
                  nativeInputProps={{
                    type: "text",
                    name: "code",
                    required: true,
                    autoComplete: "one-time-code",
                    inputMode: "numeric",
                    pattern: "[0-9]{6}",
                    maxLength: 6,
                  }}
                />
              </div>
            </div>

            <div>
              <Button
                type="submit"
                priority="primary"
                style={{
                  width: "100%",
                  display: "flex",
                  justifyContent: "center",
                }}
                disabled={isConfirming}
              >
                {isConfirming ? "Confirmation en cours..." : "Confirmer mon rendez-vous"}
              </Button>
            </div>
          </form>
        </div>
      </section>
    </div>
  );

  return (
    <>
      {confirmationView}
      <div
        hidden={Boolean(pendingBooking)}
        style={{
          background: "linear-gradient(2deg, #EFEFFF 14.57%, #FCFCFF 83.36%)",
          backgroundRepeat: "no-repeat",
          paddingTop: "1px",
        }}
      >
        <section className={fr.cx("fr-container") + " st-contact-page"}>
          <NextSeo
            title={currentPageLabel}
            description="Test d'éligibilité à la Suite territoriale"
          />
          <div>
            <Breadcrumb currentPageLabel={currentPageLabel} segments={currentPageBreadcrumbs} />
          </div>

          <div className="page-wrapper">
            {submitStatus && !submitStatus.success && (
              <Alert
                className={fr.cx("fr-mb-4w")}
                severity="error"
                title="Erreur lors de l’envoi"
                description={submitStatus.message}
                closable
                onClose={() => setSubmitStatus(null)}
              />
            )}
            <CustomAlert
              className={fr.cx("fr-mb-5w")}
              severity="info"
              title="Le formulaire est réservé à la collectivité."
              description="Il permet d’informer les organisations de votre intérêt et à vous recontacter. Il n’y a aucun engagement de votre part."
            >
              <p
                className={fr.cx("fr-text--xs", "fr-mb-0", "fr-mt-1w")}
                style={{ color: "var(--text-default-grey)" }}
              >
                Les champs obligatoires sont marqués d’un astérisque *
              </p>
            </CustomAlert>

            <form className="form-wrapper" onSubmit={handleSubmit}>
              <div>
                <Button
                  priority="tertiary no outline"
                  iconPosition="left"
                  iconId="fr-icon-arrow-left-line"
                  linkProps={{ href: `/bienvenue/${commune.siret}` }}
                  size="small"
                  className="fr-mb-1w"
                >
                  Retour
                </Button>
                <h3 className={fr.cx("fr-h3", "fr-mb-0")}>Formulaire de contact</h3>
              </div>

              <div className="form-section">
                <label className="form-section-title">
                  <div>
                    <img src="/icons/cityhall.svg" alt="Collectivité" width={18} />
                  </div>
                  <h6 className={fr.cx("fr-mb-0")}>La collectivité</h6>
                </label>
                <div className="form-section-content">
                  <div className={fr.cx("fr-mb-2w") + " id-card"}>
                    <p className={fr.cx("fr-mb-0", "fr-text--lg", "fr-text--bold")}>
                      {commune.name}
                      {commune.type === "commune" && commune.zipcode ? ` (${commune.zipcode})` : ""}
                    </p>
                    <div>
                      <i className={fr.cx("fr-icon-phone-line", "fr-icon--sm")} />
                      <p className={fr.cx("fr-text--sm", "fr-mb-0")}>
                        {commune.phone || "Inconnu"}
                      </p>
                    </div>
                    <div>
                      <i className={fr.cx("fr-icon-mail-line", "fr-icon--sm")} />
                      <p className={fr.cx("fr-text--sm", "fr-mb-0")}>
                        {commune.email_official || "Inconnu"}
                      </p>
                    </div>
                  </div>
                  <Link
                    href={commune.service_public_url || ""}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={fr.cx("fr-link", "fr-text--xs", "fr-mb-0")}
                  >
                    Une information est erronée ? Modifiez-la sur service-public.gouv.fr
                  </Link>
                </div>
              </div>

              <div className="form-section">
                <label className="form-section-title">
                  <div>
                    <img src="/icons/person.svg" alt="Vos coordonnées" width={13} />
                  </div>
                  <h6 className={fr.cx("fr-mb-0")}>Vos coordonnées</h6>
                </label>
                <div className="form-section-content">
                  <div className={fr.cx("fr-mb-3w")}>
                    <Input
                      label="Nom *"
                      nativeInputProps={{
                        type: "text",
                        name: "name",
                        required: true,
                        autoComplete: "name",
                      }}
                    />
                  </div>
                  <div className={fr.cx("fr-mb-3w")}>
                    <Input
                      label="Prénom *"
                      nativeInputProps={{
                        type: "text",
                        name: "firstname",
                        required: true,
                        autoComplete: "firstname",
                      }}
                    />
                  </div>
                  <div className={fr.cx("fr-mb-3w")}>
                    <Input
                      label="Fonction dans votre collectivité *"
                      nativeInputProps={{
                        type: "text",
                        name: "role",
                        required: true,
                        autoComplete: "role",
                      }}
                    />
                  </div>
                  <div>
                    <Input
                      label="Email *"
                      nativeInputProps={{
                        type: "email",
                        name: "email",
                        required: true,
                        autoComplete: "email",
                      }}
                    />
                    <p
                      className={fr.cx("fr-mt-2w", "fr-text--xs", "fr-mb-0")}
                      style={{ color: "var(--text-default-info)" }}
                    >
                      <span
                        className={fr.cx("fr-icon-info-fill", "fr-icon--sm", "fr-mr-1w")}
                        aria-hidden="true"
                      ></span>
                      <span>
                        Si elle existe, veuillez utiliser une adresse nominative avec le nom de
                        domaine de votre collectivité (exemple : p.nom@commune.fr)
                      </span>
                    </p>
                  </div>
                </div>
              </div>

              {!showRendezVous && (
                <div className="form-section">
                  <label className="form-section-title">
                    <div>
                      <img src="/icons/services.svg" alt="Votre demande" width={13} />
                    </div>
                    <h6 className={fr.cx("fr-mb-0")}>Votre demande</h6>
                  </label>
                  <div className="form-section-content">
                    {perimetreOperators.length > 0 && (
                      <div className={fr.cx("fr-mb-3w")}>
                        <p className={fr.cx("fr-text--lg", "fr-text--bold", "fr-mb-1w")}>
                          Structure de mutualisation
                        </p>
                        <p
                          className={fr.cx("fr-text--xs", "fr-mb-2w")}
                          style={{ color: "var(--light-text-mention-grey, #666)" }}
                        >
                          Si vous la sélectionnez, la structure vous contactera pour préciser les
                          modalités d'adhésion.
                        </p>
                        <Checkbox
                          small
                          options={perimetreOperators.map((op) => ({
                            label: (
                              <span>
                                Je souhaite que <strong>{op.name_with_article || op.name}</strong>{" "}
                                me recontacte.
                              </span>
                            ),
                            nativeInputProps: {
                              name: "operatorId",
                              value: op.id,
                              checked: selectedOperatorId === op.id,
                              onChange: () => {
                                setSelectedOperatorId((prev) => (prev === op.id ? null : op.id));
                              },
                            },
                          }))}
                        />
                      </div>
                    )}

                    {selectedServices.length > 0 && (
                      <div className={fr.cx("fr-mb-3w")}>
                        <p className={fr.cx("fr-text--lg", "fr-text--bold", "fr-mb-1w")}>
                          Services
                        </p>
                        <Checkbox
                          small
                          options={selectedServices.map((s) => ({
                            label: s.name,
                            hintText: s.description || "",
                            nativeInputProps: {
                              name: "services",
                              value: String(s.id),
                              checked: !uncheckedServices.includes(s.id),
                              onChange: () => toggleService(s.id),
                            },
                          }))}
                        />
                      </div>
                    )}

                    <div>
                      <p className={fr.cx("fr-mb-2w", "fr-text--lg", "fr-text--bold")}>
                        Précisions
                      </p>
                      <p
                        className={fr.cx("fr-text--xs", "fr-mb-1w")}
                        style={{ color: "var(--light-text-mention-grey, #666)" }}
                      >
                        Vous pouvez par exemple préciser les services qui vous intéressent ainsi que
                        vos préférences (moyens et horaires) pour la prise de contact.
                      </p>
                      <Input
                        label=""
                        textArea
                        nativeTextAreaProps={{
                          name: "precisions",
                          required: false,
                          value: precisions,
                          onChange: (event) => setPrecisions(event.target.value),
                          style: {
                            minHeight: "96px",
                            minWidth: "100%",
                            maxWidth: "100%",
                          },
                        }}
                      />
                    </div>
                  </div>
                </div>
              )}

              {showRendezVous && (
                <div className="form-section">
                  <label className="form-section-title">
                    <div>
                      <img src="/icons/services.svg" alt="Votre rendez-vous" width={13} />
                    </div>
                    <h6 className={fr.cx("fr-mb-0")}>Votre rendez-vous</h6>
                  </label>
                  <div className="form-section-content">
                    {showRendezVousIndividuel ? (
                      <>
                        <p className={fr.cx("fr-text--lg", "fr-text--bold", "fr-mb-1w")}>
                          Rendez-vous individuel
                        </p>
                        <p
                          className={fr.cx("fr-text--xs", "fr-mb-2w")}
                          style={{ color: "var(--light-text-mention-grey, #666)" }}
                        >
                          Choisissez un créneau pour un rendez-vous individuel avec l’équipe de
                          l’ANCT.
                        </p>
                        <fieldset className="fr-mb-3w rendez-vous-calendar">
                          <legend className="fr-sr-only">
                            Choisissez un créneau de rendez-vous
                          </legend>
                          <div className="rendez-vous-calendar__days">
                            {rendezVousDays.map((day) => (
                              <div className="rendez-vous-calendar__day" key={day.key}>
                                <p className="rendez-vous-calendar__day-title">{day.label}</p>
                                <div className="rendez-vous-calendar__slots">
                                  {day.slots.map((slot) => (
                                    <label className="rendez-vous-calendar__slot" key={slot.value}>
                                      <input
                                        className="rendez-vous-calendar__input"
                                        type="radio"
                                        name="rendezVous"
                                        value={slot.value}
                                        aria-label={slot.label}
                                        required
                                      />
                                      <span className="rendez-vous-calendar__slot-label">
                                        {slot.timeLabel}
                                      </span>
                                    </label>
                                  ))}
                                </div>
                              </div>
                            ))}
                          </div>
                          <label className="rendez-vous-calendar__none">
                            <input type="radio" name="rendezVous" value={NO_SLOT_VALUE} required />
                            <span>{NO_SLOT_VALUE}</span>
                          </label>
                        </fieldset>
                      </>
                    ) : (
                      webinaires.length > 0 && (
                        <>
                          <p className={fr.cx("fr-text--lg", "fr-text--bold", "fr-mb-1w")}>
                            Présentation en ligne
                          </p>
                          <p
                            className={fr.cx("fr-text--xs", "fr-mb-2w")}
                            style={{ color: "var(--light-text-mention-grey, #666)" }}
                          >
                            Pour vous accompagner à utiliser les services de la Suite territoriale,
                            inscrivez-vous à un webinaire de présentation.
                          </p>
                          <RadioButtons
                            className={fr.cx("fr-mb-3w") + " rendez-vous-options"}
                            legend={<span className="fr-sr-only">Choisissez un webinaire</span>}
                            options={[
                              ...webinaires.map((webinaire) => ({
                                label: webinaire.label,
                                nativeInputProps: {
                                  name: "webinaire",
                                  value: webinaire.value,
                                  required: true,
                                },
                              })),
                              {
                                label: NO_SLOT_VALUE,
                                nativeInputProps: {
                                  name: "webinaire",
                                  value: NO_SLOT_VALUE,
                                  required: true,
                                },
                              },
                            ]}
                          />
                        </>
                      )
                    )}

                    {selectedServices.length > 0 && (
                      <div className={fr.cx("fr-mb-3w")}>
                        <p className={fr.cx("fr-text--lg", "fr-text--bold", "fr-mb-1w")}>
                          Services
                        </p>
                        <Checkbox
                          small
                          options={selectedServices.map((s) => ({
                            label: s.name,
                            hintText: s.description || "",
                            nativeInputProps: {
                              name: "services",
                              value: String(s.id),
                              checked: !uncheckedServices.includes(s.id),
                              onChange: () => toggleService(s.id),
                            },
                          }))}
                        />
                      </div>
                    )}

                    <div>
                      <p className={fr.cx("fr-mb-2w")}>Précisions</p>
                      <p
                        className={fr.cx("fr-text--xs", "fr-mb-1w")}
                        style={{ color: "var(--light-text-mention-grey, #666)" }}
                      >
                        Vous pouvez indiquer par exemple les services qui vous intéressent.
                      </p>
                      <Input
                        label=""
                        textArea
                        nativeTextAreaProps={{
                          name: "precisions",
                          required: false,
                          value: precisions,
                          onChange: (event) => setPrecisions(event.target.value),
                          style: {
                            minHeight: "96px",
                            minWidth: "100%",
                            maxWidth: "100%",
                          },
                        }}
                      />
                    </div>
                  </div>
                </div>
              )}

              <div>
                <Checkbox
                  className={fr.cx("fr-mb-2w")}
                  options={[
                    {
                      label: (
                        <span>
                          J&rsquo;accepte la{" "}
                          <Link
                            href="/politique-de-confidentialite"
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            politique de confidentialité des données
                          </Link>
                        </span>
                      ),
                      nativeInputProps: {
                        name: "cgu_accepted",
                        value: "yes",
                        required: true,
                      },
                    },
                  ]}
                  state="default"
                />
              </div>

              <div>
                <Button
                  type="submit"
                  priority="primary"
                  style={{
                    width: "100%",
                    display: "flex",
                    justifyContent: "center",
                    marginBottom: "1rem",
                  }}
                  disabled={isSubmitting}
                >
                  {isSubmitting ? "Envoi en cours..." : "Continuer"}
                </Button>
                <Button
                  priority="tertiary no outline"
                  linkProps={{ href: `/bienvenue/${commune.siret}` }}
                  style={{
                    width: "100%",
                    display: "flex",
                    justifyContent: "center",
                    textDecoration: "underline",
                  }}
                >
                  Revenir plus tard
                </Button>
              </div>
            </form>
          </div>
        </section>
      </div>
    </>
  );
}

export const getServerSideProps: GetServerSideProps = async (context) => {
  const { siret } = context.query;

  if (!siret || typeof siret !== "string") {
    return {
      redirect: {
        destination: `/bienvenue/${siret}`,
        permanent: false,
      },
    };
  }

  const commune = await findOrganizationsWithOperators(siret);

  if (!commune) {
    return {
      redirect: {
        destination: `/bienvenue/${siret}`,
        permanent: false,
      },
    };
  }

  const allServices = await findAllServices();

  // Resolve operator id from query param
  const operatorIdParam =
    typeof context.query.operator === "string" ? context.query.operator : null;

  // Resolve selected services from query param (comma-separated IDs)
  const servicesParam = typeof context.query.services === "string" ? context.query.services : "";
  const serviceIds = new Set(
    servicesParam
      .split(",")
      .map(Number)
      .filter((id) => !isNaN(id) && id > 0),
  );
  const selectedServices = allServices.filter((s) => serviceIds.has(s.id));

  // The rendez-vous or webinaire slot replaces the structure de mutualisation
  // block when no OPSN covers the collectivité (ANCT accompanies it).
  const hasPerimetreOperator = (commune.operators || []).some((op) => op.isPerimetre);
  let webinaires: WebinaireSlot[] = [];
  let rendezVousSlots: RendezVousSlot[] = [];
  if (!hasPerimetreOperator) {
    if (hasRendezVousCriteria(commune.rcpnt, commune.email_official)) {
      try {
        const slots = await getRendezVousSlots();
        rendezVousSlots = slots.map(({ value, label }) => ({ value, label }));
      } catch (error) {
        console.error("Error fetching rendez-vous slots:", error);
      }
    }
    if (rendezVousSlots.length === 0) {
      try {
        webinaires = await getUpcomingWebinaireSlots();
      } catch (error) {
        console.error("Error fetching webinaires:", error);
      }
    }
  }

  const communeData: Commune = JSON.parse(JSON.stringify(commune));

  return {
    props: {
      commune: communeData,
      operatorId: operatorIdParam,
      selectedServices: JSON.parse(JSON.stringify(selectedServices)),
      webinaires,
      rendezVousSlots,
    },
  };
};
