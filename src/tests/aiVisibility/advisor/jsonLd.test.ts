import assert from "node:assert/strict";
import test from "node:test";
import { buildCorrectionNote, buildJsonLd } from "../../../agents/aiVisibility/advisor/tools/jsonLd";
import { INPUT_SNAPSHOT } from "./fixtures";

type Node = Record<string, unknown>;
const OPEN = '<script type="application/ld+json">';

function parseLd(content: string): Node[] {
    assert.ok(content.startsWith(OPEN) && content.endsWith("</script>"), "wrapped in a JSON-LD script tag");
    const body = JSON.parse(content.slice(OPEN.length, -"</script>".length)) as { "@context": string; "@graph": Node[] };
    assert.equal(body["@context"], "https://schema.org");
    return body["@graph"];
}

test("JSON-LD describes the organization and the product from the ground truth only", () => {
    const { content, facts_used } = buildJsonLd(INPUT_SNAPSHOT);
    const graph = parseLd(content);
    const org = graph.find((n) => n["@type"] === "Organization");
    const app = graph.find((n) => n["@type"] === "SoftwareApplication");

    assert.equal(org?.name, "Ledgerly");
    assert.equal(org?.url, "https://ledgerly.example.com");
    assert.equal(org?.foundingDate, "2022");
    assert.deepEqual(org?.sameAs, ["https://www.g2.com/products/ledgerly", "https://www.linkedin.com/company/ledgerly"]);

    assert.equal(app?.name, "Ledgerly");
    assert.equal(app?.applicationCategory, "bookkeeping software");
    assert.equal(app?.description, INPUT_SNAPSHOT.ground_truth.product_description);
    assert.equal(app?.featureList, "automatic expense categorization, automated invoice reminders");
    assert.deepEqual(app?.offers, { "@type": "Offer", description: "Subscription, $19 per month" });

    assert.deepEqual(facts_used.map((f) => f.field).sort(), ["founding_year", "key_differentiators", "pricing_model", "product_description", "website"]);
});

test("missing facts are omitted, never invented", () => {
    const { content, facts_used } = buildJsonLd({ ...INPUT_SNAPSHOT, ground_truth: { product_description: "AI bookkeeping assistant" }, public_surfaces: {} });
    assert.doesNotMatch(content, /undefined|null/);
    const graph = parseLd(content);
    const org = graph.find((n) => n["@type"] === "Organization");
    const app = graph.find((n) => n["@type"] === "SoftwareApplication");
    assert.equal("foundingDate" in (org ?? {}), false);
    assert.equal("url" in (org ?? {}), false);
    assert.equal("sameAs" in (org ?? {}), false);
    assert.equal("offers" in (app ?? {}), false);
    assert.equal("featureList" in (app ?? {}), false);
    assert.deepEqual(facts_used.map((f) => f.field), ["product_description"]);
});

test("a value cannot break out of the script tag", () => {
    const { content } = buildJsonLd({ ...INPUT_SNAPSHOT, ground_truth: { product_description: "Fast </script><script>alert(1)</script> books" } });
    assert.equal(content.split("</script>").length - 1, 1, "only the closing tag of the block itself");
    const app = parseLd(content).find((n) => n["@type"] === "SoftwareApplication");
    assert.equal(app?.description, "Fast </script><script>alert(1)</script> books", "the value survives a JSON round trip");
});

test("the correction note states the current value and the outdated one", () => {
    const note = buildCorrectionNote("Ledgerly", "funding stage", "Series A", "Seed");
    assert.match(note, /Ledgerly/);
    assert.match(note, /Series A/);
    assert.match(note, /Seed/);
});
