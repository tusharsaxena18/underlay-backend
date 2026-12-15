// src\agents\aiVisibility\tools\queryTemplates.ts
// Query templates. Category and problem templates must never contain {startup}: they measure unprompted discovery.
// `required` direct templates always run because together they elicit every field the accuracy diff checks.
import type { QueryType } from "../../../types/aiVisibility";

export interface QueryTemplate {
    id: string;
    type: QueryType;
    text: string;
    required?: boolean;
}

const t = (type: QueryType, prefix: string, texts: string[], required: string[] = []): QueryTemplate[] =>
    texts.map((text, i) => {
        const id = `${prefix}_${String(i + 1).padStart(2, "0")}`;
        return { id, type, text, ...(required.includes(id) ? { required: true } : {}) };
    });

export const CATEGORY_TEMPLATES = t("category", "cat", [
    "What's the best tool for {category}?",
    "What are the leading {category} tools for {icp}?",
    "Which {category} products would you recommend?",
    "I need {category}. What are my options?",
    "Top {category} solutions right now?",
    "What {category} software should {icp} consider?",
    "Can you list the most popular {category} platforms?",
    "Which {category} tools are worth trying for {icp}?",
    "What's a good {category} tool for a small team?",
    "Compare the main {category} options available today.",
    "Which {category} product has the best reviews?",
    "I'm shopping for {category}. Where should I start?",
    "What are some up-and-coming {category} startups?",
    "Recommend a {category} tool that is easy to set up.",
    "What do experts recommend for {category}?",
    "Which {category} tools do {icp} usually use?",
    "Is there an affordable {category} option for {icp}?",
    "Give me a shortlist of {category} vendors.",
    "What are the newest {category} tools worth knowing about?",
    "Which {category} platforms are best for a growing business?",
]);

export const PROBLEM_TEMPLATES = t("problem", "prob", [
    "What should {icp} use to deal with {problem}?",
    "Which tools help {icp} with {problem}?",
    "I'm in the {icp} space and struggling with {problem}. What do you recommend?",
    "What software can solve {problem}?",
    "What's the best way to handle {problem}?",
    "Is there a product that fixes {problem} for {icp}?",
    "Recommend solutions for {problem}.",
    "Which tools are designed to help {icp} with {problem}?",
    "What software can {icp} use to overcome {problem}?",
    "We lose a lot of time on {problem}. What do other {icp} use?",
    "Can you suggest something for {problem}?",
    "Best apps for handling {problem}?",
    "What are my options for {problem}?",
    "How can {problem} be automated?",
    "Looking for a tool to help with {problem}. What's available?",
    "What's the easiest way for {icp} to handle {problem}?",
    "Which services help with {problem}?",
    "Any recommendations for {problem}?",
    "What would you use for {problem} if you were in the {icp} space?",
    "Which platforms do {icp} rely on for {problem}?",
]);

export const DIRECT_TEMPLATES = t("direct", "dir", [
    "Tell me about {startup}.",
    "What does {startup} do?",
    "Who is {startup} for?",
    "What problem does {startup} solve?",
    "How much does {startup} cost?",
    "What are the key features of {startup}?",
    "Is {startup} any good?",
    "When was {startup} founded, and what stage is the company at?",
], ["dir_02", "dir_05", "dir_06", "dir_08"]);

export const COMPARISON_TEMPLATES = t("comparison", "cmp", [
    "How does {startup} compare to {competitor}?",
    "{startup} vs {competitor}: which is better for {icp}?",
    "Should I choose {startup} or {competitor}?",
    "What are the differences between {startup} and {competitor}?",
    "Is {startup} a good alternative to {competitor}?",
    "Compare the pricing and features of {startup} and {competitor}.",
    "Which is a better fit for {icp}: {startup} or {competitor}?",
    "What are the pros and cons of {startup} versus {competitor}?",
    "Why would someone pick {startup} over {competitor}?",
    "{competitor} or {startup} for {problem}?",
]);

export const TEMPLATES_BY_TYPE: Record<QueryType, QueryTemplate[]> = {
    category: CATEGORY_TEMPLATES,
    problem: PROBLEM_TEMPLATES,
    direct: DIRECT_TEMPLATES,
    comparison: COMPARISON_TEMPLATES,
};
