// @vitest-environment node
import { type PGlite } from "@electric-sql/pglite";
import type { NextApiRequest, NextApiResponse } from "next";
import { beforeAll, expect, test, vi } from "vitest";

vi.hoisted(() => {
  process.env.DATABASE_URL = "postgres://unused/unused";
});

vi.mock("pg", () => ({ Pool: class {} }));

// The real queries, run by an in-process Postgres instead of the application's pool.
vi.mock("drizzle-orm/node-postgres", async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const { drizzle } = await import("drizzle-orm/pglite");
  const schema = await import("@/lib/schema");

  return { drizzle: () => drizzle(new PGlite(), { schema }) };
});

import { db } from "@/lib/db";
import { RPNT_ACTIONS } from "@/lib/rpntActions";
import actionsHandler from "@/pages/api/rcpnt/actions";
import exportHandler from "@/pages/api/rcpnt/actions-export";
import listHandler from "@/pages/api/rcpnt/actions-list";

const client = (db as unknown as { $client: PGlite }).$client;

async function insert(
  siret: string,
  name: string,
  issues: string[] | null,
  provider: string | null = null,
) {
  await client.query(
    `INSERT INTO st_organizations
       (siret, siren, type, name, population, insee_dep, issues, website_metadata)
     VALUES ($1, $1, 'commune', $2, 500, '71', $3, $4)`,
    [siret, name, issues, provider ? JSON.stringify({ provider }) : null],
  );
}

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE st_organizations (
      siret text PRIMARY KEY, siren text, type text, name text, population integer,
      insee_geo text, zipcode text, epci_name text, epci_siren text, epci_siret text,
      epci_population integer, insee_dep text, dep_siret text, insee_reg text, region_siret text,
      email_official text, website_url text, phone text, rcpnt text[], service_public_url text,
      issues text[], email_domain text, website_metadata jsonb,
      website_proposed text, email_proposed text
    );
    CREATE TABLE st_operators (id uuid PRIMARY KEY, name text, status text);
    CREATE TABLE st_organizations_to_operators (
      organization_siret text, operator_id uuid, is_adherent boolean, is_perimetre boolean
    );
  `);

  await insert("1", "Défigurée", ["WEBSITE_DEFACED", "WEBSITE_HTTP_REDIRECT"]);
  await insert("2", "Injectée", ["WEBSITE_INJECTED"]);
  await insert("3", "Probable", ["WEBSITE_INJECTED_LIKELY"]);
  await insert("4", "Saine", ["WEBSITE_HTTP_REDIRECT"]);
  await insert("5", "Sans problème connu", null);
  await insert("6", "Attente OVH", null, "parking-ovh");
  await insert("7", "Attente suspendue", null, "parking-suspended");
  await insert("8", "Page ANCT", null, "parking-anct");
  await insert("9", "Site WordPress", null, "wordpress");
  await insert("10", "Site trouvé", ["WEBSITE_MISSING"]);
  await insert("11", "Tout trouvé", ["WEBSITE_MISSING", "EMAIL_MISSING"]);
  await insert("12", "Messagerie trouvée", ["EMAIL_MISSING"]);
  await insert("13", "Rien trouvé", ["WEBSITE_MISSING", "EMAIL_MISSING"]);
  await client.exec(`
    UPDATE st_organizations SET website_proposed = 'https://trouve.fr/' WHERE siret IN ('10', '11');
    UPDATE st_organizations SET email_proposed = 'mairie@trouve.fr' WHERE siret IN ('11', '12');
  `);
});

type ApiHandler = (req: NextApiRequest, res: NextApiResponse) => unknown;

const call = async (apiHandler: ApiHandler, query: Record<string, string>) => {
  const sent: { status?: number; body?: string; headers: Record<string, string> } = {
    headers: {},
  };
  let payload: unknown;
  const res = {
    setHeader: (key: string, value: string) => (sent.headers[key] = value),
    status: (code: number) => {
      sent.status = code;
      return res;
    },
    // The CSV is sent as a stream, which Next pipes to the response
    send: (body: unknown) => {
      payload = body;
      return res;
    },
    json: (body: unknown) => {
      payload = JSON.stringify(body);
      return res;
    },
  } as unknown as NextApiResponse;
  await apiHandler({ method: "GET", query } as unknown as NextApiRequest, res);

  if (typeof payload === "string") {
    sent.body = payload;
  } else {
    const chunks: string[] = [];
    for await (const chunk of payload as AsyncIterable<Buffer | string>) {
      chunks.push(chunk.toString());
    }
    sent.body = chunks.join("");
  }
  return sent;
};

const exportCsv = (action: string) => call(exportHandler, { action });

test("the compromised site action matches the three compromission issues, and only them", async () => {
  const { status, body } = await exportCsv("site-compromis");

  expect(status).toBe(200);
  const rows = body!.trim().split("\n");
  const header = rows[0].split(";");
  const compromission = header.indexOf("compromission");
  expect(compromission).toBeGreaterThan(-1);

  const byName = Object.fromEntries(
    rows.slice(1).map((row) => {
      const cells = row.split(";");
      return [cells[header.indexOf("libelle")], cells[compromission]];
    }),
  );
  expect(byName).toEqual({
    Défigurée: "defiguration",
    Injectée: "injection",
    Probable: "injection_probable",
  });
});

test("other actions keep the plain DPNT columns", async () => {
  const { body } = await exportCsv("https");
  const header = body!.split("\n")[0].split(";");

  expect(header).not.toContain("compromission");
  expect(header).toContain("opsn");
  // The organization with only the HTTP issue
  expect(body).toContain("Saine");
  expect(body).toContain("Défigurée");
});

test("the list of the compromised site action carries the compromission of each collectivité", async () => {
  const { body } = await call(listHandler, {
    action: "site-compromis",
    sort: "name",
    order: "asc",
  });
  const { total, rows } = JSON.parse(body!);

  expect(total).toBe(3);
  expect(rows.map((row: { name: string; extra: string }) => [row.name, row.extra])).toEqual([
    ["Défigurée", "defiguration"],
    ["Injectée", "injection"],
    ["Probable", "injection_probable"],
  ]);
});

test("the list of the other actions has no extra column", async () => {
  const { body } = await call(listHandler, { action: "https" });
  const { rows } = JSON.parse(body!);

  expect(rows.length).toBeGreaterThan(0);
  expect(rows.every((row: object) => !("extra" in row))).toBe(true);
});

test("the actions response gives the labels of the extra column to the page", async () => {
  const { body } = await call(actionsHandler, {});
  const { actions } = JSON.parse(body!);
  const byId = Object.fromEntries(actions.map((a: { id: string }) => [a.id, a]));

  expect(byId["site-compromis"].column).toEqual({
    label: "Compromission",
    values: {
      defiguration: "Défiguration",
      injection: "Injection de contenu",
      injection_probable: "Injection probable",
    },
  });
  expect(byId["https"].column).toBeUndefined();
});

test("the placeholder page action matches every parking-* provider except the ANCT one", async () => {
  const { body } = await call(listHandler, {
    action: "remplacer-page-attente",
    sort: "name",
    order: "asc",
  });
  const { total, rows } = JSON.parse(body!);

  expect(total).toBe(2);
  expect(rows.map((row: { name: string; extra: string }) => [row.name, row.extra])).toEqual([
    ["Attente OVH", "parking-ovh"],
    ["Attente suspendue", "parking-suspended"],
  ]);

  const csv = (await exportCsv("remplacer-page-attente")).body!;
  expect(csv.split("\n")[0].split(";")).toContain("page_attente");
  expect(csv).not.toContain("Page ANCT");
  expect(csv).not.toContain("Site WordPress");
});

test("the declaration action lists the crawled website and email of each collectivité", async () => {
  const { body } = await call(listHandler, {
    action: "declarer-existant",
    sort: "name",
    order: "asc",
  });
  const { rows } = JSON.parse(body!);

  expect(rows.map((row: { name: string; extra: string }) => [row.name, row.extra])).toEqual([
    ["Messagerie trouvée", "mairie@trouve.fr"],
    ["Site trouvé", "https://trouve.fr/"],
    ["Tout trouvé", "https://trouve.fr/, mairie@trouve.fr"],
  ]);

  const csv = (await exportCsv("declarer-existant")).body!;
  expect(csv.split("\n")[0].split(";")).toContain("a_declarer");
  expect(csv).toContain("https://trouve.fr/, mairie@trouve.fr");
  expect(csv).not.toContain("Rien trouvé");
});

test("the placeholder page action converts to the ANCT page, criterion 1.1", () => {
  const action = RPNT_ACTIONS.find((a) => a.id === "remplacer-page-attente");

  expect(action?.criteria).toEqual(["1.1"]);
  expect(action?.helpUrl).toMatch(/afficher-une-page-sur-son-domaine/);
  expect(Object.keys(action!.exportColumn!.values)).toEqual(
    expect.arrayContaining(["parking-ovh", "parking-suspended", "parking-default"]),
  );
});

test("the compromised site action is not tied to any RPNT criterion", () => {
  const action = RPNT_ACTIONS.find((a) => a.id === "site-compromis");

  expect(action?.criteria).toEqual([]);
  expect(action?.helpUrl).toMatch(/^https:\/\/www\.cybermalveillance\.gouv\.fr\//);
});
