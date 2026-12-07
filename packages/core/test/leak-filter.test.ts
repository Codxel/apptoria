import { describe, expect, it } from "vitest";
import { assertClientSafe, findLeaks, findLeaksIn, LeakError } from "../src/leak-filter.js";

function rules(text: string, options?: Parameters<typeof findLeaks>[1]): string[] {
  return [...new Set(findLeaks(text, options).map((l) => l.rule))];
}

describe("findLeaks: one positive per pattern", () => {
  it.each([
    // brain_path
    ["brain_path", "See brain/decisions/0004-client-app-stack.md for details."],
    ["brain_path", "Según brain\\glosario.md, el pedido es de un repartidor."],
    ["brain_path", "As recorded in decisions/0004."],
    ["brain_path", "Como se aprendió en lessons/0003."],
    ["brain_path", "Read 0004-client-app-stack.md first."],
    ["brain_path", "Lee 0007-puntos-con-fuente.md antes."],
    // brain_word
    ["brain_word", "The brain already settled this."],
    ["brain_word", "El cerebro ya lo decidió."],
    // source_label
    ["source_label", "Login method (source: standard)."],
    ["source_label", "Método de acceso, fuente: user."],
    ["source_label", 'kind="assumption"'],
    ["source_label", "Drivers see their orders [user]."],
    ["source_label", "Los repartidores ven sus pedidos (assumption)."],
    ["source_label", "Resolved with the brain: factory layer."],
    ["source_label", "Factory standard: secure login."],
    ["source_label", "You specified this: each driver sees their orders."],
    ["source_label", "Assumption (unanswered): Q1."],
    ["source_label", "Estándar de la fábrica: acceso seguro."],
    ["source_label", "Estandar de la fabrica: acceso seguro."],
    // decision_id
    ["decision_id", "This follows decision 0004."],
    ["decision_id", "See ADR-0007."],
    ["decision_id", "As in decisions #012."],
    ["decision_id", "Esto sigue la decisión 0004."],
    ["decision_id", "Ver decisiones 0012."],
    // machine_name
    ["machine_name", "The product supervisor asked this."],
    ["machine_name", "The orchestrator will continue."],
    ["machine_name", "Checked by the security reviewer."],
    ["machine_name", "Then the brain writer records it."],
    ["machine_name", "Sent to securityReviewer."],
    ["machine_name", "El supervisor de producto preguntó esto."],
    ["machine_name", "El orquestador continuará."],
    ["machine_name", "Lo revisa el normalizador."],
    ["machine_name", "Lo clasifica el clasificador de riesgo."],
    // model_name
    ["model_name", "Written by Claude."],
    ["model_name", "Powered by Anthropic."],
    ["model_name", "Model claude-opus-5-5 was used."],
    ["model_name", "Opus wrote the plan."],
    ["model_name", "Built with the Agent SDK."],
    ["model_name", "Lo escribió Sonnet."],
    ["model_name", "Lo revisó Haiku y luego Fable."],
    // internal_path
    ["internal_path", "Files live in ~/.apptoria/runs."],
    ["internal_path", "Set APPTORIA_AGENT_RUNNER=fake."],
    ["internal_path", "See runs/T-0001 for logs."],
    ["internal_path", "Configured in factory.config.ts."],
    ["internal_path", "Compare with plan.internal.md."],
    ["internal_path", "Revisa questionnaire.internal en la carpeta."],
  ])("%s: %s", (rule, text) => {
    expect(rules(text)).toContain(rule);
  });

  it("reports the match, index and an excerpt", () => {
    const text = "Nothing here. The orchestrator will continue.";
    const [leak] = findLeaks(text);
    expect(leak).toMatchObject({ rule: "machine_name", match: "orchestrator" });
    expect(leak?.index).toBe(text.indexOf("orchestrator"));
    expect(leak?.excerpt).toContain("orchestrator");
  });

  it("is case-insensitive", () => {
    expect(rules("THE BRAIN")).toContain("brain_word");
    expect(rules("claude")).toContain("model_name");
  });
});

const sampleClientQuestion = {
  id: "Q3",
  topic: "roles",
  question: "Which orders can each driver see?",
  why_it_matters: "Defines permissions and which screens each role sees.",
  type: "single",
  options: [
    { id: "a", text: "Only their own" },
    { id: "b", text: "All orders in their zone" },
    { id: "c", text: "All orders" },
  ],
  suggestion: ["a"],
  free_text: {
    label: "Other answer or details",
    hint: "For example: their own and their supervisor's.",
  },
  if_unanswered: "We will assume 'Only their own'.",
};

describe("findLeaks: negatives", () => {
  it.each([
    "Assumptions we made",
    "Supuestos que hicimos",
    "the user logs in",
    "El usuario inicia sesión.",
    "supervisors see all orders",
    "And supervisors see all orders in their zone.",
    "question",
    "Each question has a suggested answer.",
    "We follow the standard login flow.",
    "The builder of the house is the owner.",
    "Brainstorm session on Monday.",
    "The decision is yours.",
    "Delivery in 2026.",
    "Open the source code repository.",
  ])("%s", (text) => {
    expect(findLeaks(text)).toEqual([]);
  });

  it("the docs' sample client questionnaire is clean", () => {
    expect(findLeaksIn(sampleClientQuestion)).toEqual([]);
    expect(() => assertClientSafe({ questions: [sampleClientQuestion] })).not.toThrow();
  });
});

describe("findLeaksIn: object scan", () => {
  it("flags internal keys with their path", () => {
    const leaks = findLeaksIn({
      questions: [{ ...sampleClientQuestion, internal_reason: "We did not know." }],
      answers: [{ id: "Q3", answered_by: "operator", on_behalf_of: "client" }],
    });
    expect(leaks.filter((l) => l.rule === "internal_key").map((l) => l.match)).toEqual([
      "$.questions[0].internal_reason",
      "$.answers[0].answered_by",
      "$.answers[0].on_behalf_of",
    ]);
  });

  it.each([
    "source",
    "internal_reason",
    "point_ids",
    "answered_by",
    "on_behalf_of",
    "internalNote",
    "contradictsBrain",
  ])("flags the key %s", (key) => {
    expect(findLeaksIn({ [key]: "x" }).map((l) => l.rule)).toContain("internal_key");
  });

  it("scans every nested string value and prefixes the excerpt with its path", () => {
    const leaks = findLeaksIn({ plan: { steps: ["Login", "Ask the orchestrator"] } });
    expect(leaks).toHaveLength(1);
    expect(leaks[0]?.rule).toBe("machine_name");
    expect(leaks[0]?.excerpt.startsWith("$.plan.steps[1]:")).toBe(true);
  });

  it("does not flag internal keys inside a plain string", () => {
    expect(findLeaksIn("internal_reason and point_ids")).toEqual([]);
  });

  it("ignores numbers, booleans and null", () => {
    expect(findLeaksIn({ a: 1, b: true, c: null, d: [2, false] })).toEqual([]);
  });

  it("assertClientSafe throws a LeakError listing the rules", () => {
    expect(() => assertClientSafe({ source: { kind: "brain" } })).toThrow(LeakError);
    try {
      assertClientSafe("The brain says so, said Claude.");
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(LeakError);
      expect((error as LeakError).message).toContain("brain_word");
      expect((error as LeakError).message).toContain("model_name");
    }
  });
});

describe("requesterText", () => {
  it("exempts model names that the requester wrote", () => {
    const options = { requesterText: "Integrate Claude into the support chat" };
    expect(findLeaks("The chat will answer with Claude.", options)).toEqual([]);
    expect(findLeaks("The chat will answer with Claude.")).not.toEqual([]);
  });

  it("matches the requester's words, not substrings", () => {
    expect(rules("Built with Claude.", { requesterText: "Ask Claudette" })).toEqual(["model_name"]);
  });

  it("does not exempt other model names", () => {
    const options = { requesterText: "Integrate Claude into the support chat" };
    expect(rules("Claude, via Anthropic.", options)).toEqual(["model_name"]);
    expect(findLeaks("Claude, via Anthropic.", options).map((l) => l.match)).toEqual(["Anthropic"]);
  });

  it("applies to model_name only", () => {
    const options = {
      requesterText: "Ask the orchestrator what the brain says about decision 0004 in runs/T-0001",
    };
    expect(rules("The orchestrator", options)).toEqual(["machine_name"]);
    expect(rules("The brain", options)).toEqual(["brain_word"]);
    expect(rules("See decision 0004", options)).toEqual(["decision_id"]);
    expect(rules("See runs/T-0001", options)).toEqual(["internal_path"]);
  });
});

describe("extraTerms", () => {
  it("flags the configured model ids as model_name", () => {
    const options = { extraTerms: ["acme-large-2", "gpt-x.1"] };
    expect(rules("Generated by acme-large-2.", options)).toEqual(["model_name"]);
    expect(rules("Generated by GPT-X.1.", options)).toEqual(["model_name"]);
    expect(rules("Generated by gpt-xy1.", options)).toEqual([]);
    expect(rules("Generated by acme-large-2.")).toEqual([]);
  });

  it("ignores empty terms", () => {
    expect(findLeaks("Plain text.", { extraTerms: [""] })).toEqual([]);
  });

  it("can be exempted by the requester text like other model names", () => {
    const options = { extraTerms: ["acme-large-2"], requesterText: "Use acme-large-2 for search" };
    expect(findLeaks("Search uses acme-large-2.", options)).toEqual([]);
  });

  it("applies to object scans too", () => {
    expect(findLeaksIn({ note: "acme-large-2" }, { extraTerms: ["acme-large-2"] })).toHaveLength(1);
  });
});
