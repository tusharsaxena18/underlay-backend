# AI Visibility audit graph

Generated from the compiled LangGraph (`createAuditGraph(...).getGraph().drawMermaid()`), so it matches the code.
Solid arrows are fixed edges; dotted arrows are conditional edges. `generate_queries -.-> dispatch_provider` is a **fan-out with
`Send`**: one `dispatch_provider` branch runs per configured provider, in parallel, each with its own rate limiter, retries,
circuit breaker and error handling, so an outage in one provider stays in its branch.

This is a deterministic graph, not an agent: no node asks an LLM which node runs next and there are no cycles. The single LLM
re-read of an ambiguous answer is `parse_responses -.-> escalate_parse`, a conditional edge that runs at most once per response.
`source_trace` and `consistency_audit` join before `score_core`; `competitive_benchmark` runs after `score_core`, so its failure
leaves every earlier result intact.

```mermaid
%%{init: {'flowchart': {'curve': 'linear'}}}%%
graph TD;
	__start__([<p>__start__</p>]):::first
	validate_input(validate_input)
	load_config(load_config)
	generate_queries(generate_queries)
	consistency_audit(consistency_audit)
	dispatch_provider(dispatch_provider)
	parse_responses(parse_responses)
	escalate_parse(escalate_parse)
	cross_reference(cross_reference)
	knowledge_cutoff(knowledge_cutoff)
	source_trace(source_trace)
	score_core(score_core)
	competitive_benchmark(competitive_benchmark)
	rescore_fairness(rescore_fairness)
	recommend(recommend)
	build_output(build_output)
	persist_longitudinal(persist_longitudinal)
	__end__([<p>__end__</p>]):::last
	__start__ --> validate_input;
	build_output --> persist_longitudinal;
	competitive_benchmark --> rescore_fairness;
	consistency_audit --> score_core;
	cross_reference --> knowledge_cutoff;
	dispatch_provider --> parse_responses;
	escalate_parse --> cross_reference;
	knowledge_cutoff --> source_trace;
	load_config --> generate_queries;
	load_config --> consistency_audit;
	persist_longitudinal --> __end__;
	recommend --> build_output;
	rescore_fairness --> recommend;
	score_core --> competitive_benchmark;
	source_trace --> score_core;
	validate_input -.-> load_config;
	validate_input -.-> build_output;
	generate_queries -.-> dispatch_provider;
	generate_queries -.-> build_output;
	parse_responses -.-> escalate_parse;
	parse_responses -.-> cross_reference;
	parse_responses -.-> build_output;
	classDef default fill:#f2f0ff,line-height:1.2;
	classDef first fill-opacity:0;
	classDef last fill:#bfb6fc;
```

Regenerate after changing the graph:

```
node --require ts-node/register -e 'const {createAuditGraph,createAuditDeps}=require("./src/agents/aiVisibility/aiVisibilityAgent");const {InMemoryVisibilityStore}=require("./src/services/persistence/visibilityStore");process.stdout.write(createAuditGraph(createAuditDeps({providers:[],store:new InMemoryVisibilityStore(),escalate:null,paraphrase:null,serp:null})).getGraph().drawMermaid())'
```
