// Fictional fixture startups. "Ledgerly" has full ground truth, "Fieldnote" has thin ground truth, and
// "Orbit" has a common-word name that appears in unrelated senses ("orbit" in space, "in orbit of").
// The baseline/ folder holds real Gemini answers recorded for these startups through the ORIGINAL agent (before the
// LangGraph rewrite), with that agent's outputs. The original rejected the thin fixture (every ground-truth field was
// required), which is itself part of the recorded baseline.
export const FIXTURE_STARTUPS: Record<string, Record<string, unknown>> = {
    full: {
        startup_name: "Ledgerly",
        icp: "freelancers and solo consultants",
        problem_statement: "tracking invoices and expenses without an accountant",
        category: "bookkeeping software",
        competitors: ["QuickBooks", "FreshBooks", "Wave"],
        ground_truth: {
            product_description: "AI bookkeeping assistant that categorizes expenses and chases unpaid invoices for freelancers",
            pricing_model: "Subscription, $19 per month",
            founding_year: 2022,
            key_differentiators: ["automatic expense categorization", "automated invoice reminders", "built for solo freelancers"],
            current_stage: "Seed",
        },
    },
    thin: {
        startup_name: "Fieldnote",
        icp: "field service technicians",
        problem_statement: "writing up job reports on site",
        category: "field service software",
        competitors: ["ServiceTitan"],
        ground_truth: {
            product_description: "Voice-to-report app for field technicians",
            current_stage: "Pre-seed",
        },
    },
    collision: {
        startup_name: "Orbit",
        icp: "busy professionals",
        problem_statement: "scheduling meetings across time zones",
        category: "AI scheduling assistant",
        competitors: ["Calendly", "Reclaim.ai", "Motion"],
        ground_truth: {
            product_description: "AI scheduling assistant that finds meeting times across time zones",
            pricing_model: "Freemium, paid plan $12 per month",
            founding_year: 2021,
            key_differentiators: ["time zone aware scheduling", "calendar conflict detection"],
            current_stage: "Series A",
        },
    },
};
